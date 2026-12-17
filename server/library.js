import { cacheValue, enqueue, reserve } from './budget.js'
import { digest, optional, exclusive } from './cache.js'
import { documentKey } from './documents.js'
import { fileTools, MAX_FILE_BYTES } from './files.js'

const model = '@cf/baai/bge-m3'
const vectorLimit = Math.floor(4000000 / 1024)
const maxChunks = 12

function fileList(moodle) {
  return fileTools(moodle, courseid => moodle.api('core_course_get_contents', { courseid }))
}

async function embed(env, inputs) {
  const estimate = Math.ceil(inputs.reduce((sum, text) => sum + text.length, 0) * 0.004) + 1
  if (!await reserve(env, 'ai', estimate)) return null
  const result = await env.AI.run(model, { text: inputs, truncate_inputs: true })
  if (result.data?.length !== inputs.length || result.data.some(v => v.length !== 1024)) {
    throw new Error('Unexpected embedding dimensions')
  }
  return result.data
}

async function removeDocument(env, row) {
  if (row.vectors) {
    const ids = Array.from({ length: row.vectors }, (_, i) => row.version + '-' + i)
    await env.VECTORS.deleteByIds(ids)
  }
  const base = row.account + '/' + row.id + '/' + row.version
  await env.DOCUMENTS.delete([base + '.json', ...Array.from({ length: 5 }, (_, i) => base + '.render-' + i)])
  await env.DB.batch([
    env.DB.prepare('DELETE FROM materials WHERE id=?').bind(row.id),
    env.DB.prepare('DELETE FROM course_files WHERE id=? AND version=?').bind(row.id, row.version),
  ])
}

export async function catalog(moodle, course, enddate) {
  const { env } = moodle
  const account = await moodle.account()
  const files = await fileList(moodle).list_course_files(course)
  const { results } = await env.DB.prepare('SELECT * FROM course_files WHERE account=? AND course=?')
    .bind(account, course).all()
  const previous = new Map(results.map(row => [row.id, row]))
  const jobs = []
  const resume = []
  const removed = []
  const statements = []
  const seen = Date.now()
  for (const file of files) {
    const { id, version } = documentKey(account, course, file)
    const old = previous.get(id)
    previous.delete(id)
    if (old && old.version !== version) removed.push(old)
    const metadata = JSON.stringify(file)
    if (old?.version !== version || old.metadata !== metadata || seen - old.seen >= 86400000) {
      statements.push(env.DB.prepare(`INSERT INTO course_files(id,account,course,version,metadata,seen) VALUES (?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET metadata=excluded.metadata,seen=excluded.seen`)
        .bind(id, account, course, version, metadata, seen))
    }
    if (!file.readable || file.filesize > MAX_FILE_BYTES || !file.timemodified ||
        /\.(png|jpe?g|webp|gif|bmp)$/i.test(file.filename)) continue
    const job = { body: { type: 'file', account, course, id, version, enddate } }
    if (old?.version !== version || !old.indexed) jobs.push(job)
    else if (old.indexed === 1) {
      if (old.vectors) jobs.push(job)
      else resume.push(job)
    }
  }
  removed.push(...previous.values())
  // Always evict obsolete or revoked material, even when indexing is paused.
  for (const row of removed) await removeDocument(env, row)
  if (statements.length && !await reserve(env, 'd1', 4 * statements.length)) return
  for (let i = 0; i < statements.length; i += 50) await env.DB.batch(statements.slice(i, i + 50))
  // Bound the work per scan. Subsequent scans skip indexed versions.
  if (resume.length && jobs.length < 20) {
    const total = await env.DB.prepare('SELECT coalesce(sum(vectors),0) AS n FROM course_files').first('n')
    if (total < vectorLimit) jobs.push(...resume)
  }
  if (jobs.length) await enqueue(env, jobs.slice(0, 20))
}

export async function indexDocument(moodle, job) {
  const { env } = moodle
  const { id, version, account, course } = job
  const row = await env.DB.prepare('SELECT * FROM course_files WHERE account=? AND id=? AND version=?')
    .bind(account, id, version).first()
  if (!row || row.indexed === 2 || row.course !== course) return
  const tools = fileList(moodle)
  const file = (await tools.list_course_files(course, true)).find(item => documentKey(account, course, item).version === version)
  if (!file) return
  let text = row.indexed === 1
    ? await env.DB.prepare('SELECT body FROM materials WHERE id=? AND account=?').bind(id, account).first('body')
    : null
  if (!await reserve(env, 'd1', text === null ? 32 : 4)) return
  if (text === null) {
    const blocks = await tools.read_course_file(course, file.moduleid, file.filename, file.filepath)
    text = blocks[0].text.split('\n\n').slice(1).join('\n\n')
    // Persist lexical results even when the embedding quota is exhausted.
    await env.DB.batch([
      env.DB.prepare('DELETE FROM materials WHERE id=?').bind(id),
      env.DB.prepare('INSERT INTO materials(id,account,title,body) VALUES (?,?,?,?)')
        .bind(id, account, file.filename, text),
      env.DB.prepare('UPDATE course_files SET indexed=1 WHERE id=? AND version=?').bind(id, version),
    ])
  }
  // Spread a bounded number of windows over the whole document.
  const chunks = []
  const step = Math.max(1100, Math.ceil((text.length - 1200) / (maxChunks - 1)))
  for (let start = 0; start < text.length && chunks.length < maxChunks; start += step) {
    chunks.push({ start, text: text.slice(start, start + 1200) })
    if (start + 1200 >= text.length) break
  }
  if (env.VECTORS && chunks.length) {
    const total = await env.DB.prepare('SELECT coalesce(sum(vectors),0) AS n FROM course_files').first('n')
    if (total - row.vectors + chunks.length > vectorLimit) return
    const values = await embed(env, chunks.map(chunk => chunk.text))
    if (!values) return
    await env.DB.prepare('UPDATE course_files SET vectors=? WHERE id=? AND version=?')
      .bind(chunks.length, id, version).run()
    await env.VECTORS.upsert(values.map((vector, i) => ({
      id: version + '-' + i, namespace: account, values: vector, metadata: { id, version, start: chunks[i].start },
    })))
  }
  await env.DB.prepare('UPDATE course_files SET indexed=2 WHERE id=? AND version=?').bind(id, version).run()
}

export async function searchIndex(moodle, query, courses) {
  const { env } = moodle
  const account = await moodle.account()
  const names = new Map(courses.map(course => [course.id, course.fullname]))
  const needle = query.trim().slice(0, 256)
  if (!needle) return []
  const literal = '"' + needle.replaceAll('"', '""') + '"'
  const sql = needle.length < 3
    ? 'SELECT id,substr(body,max(1,instr(body,?)-80),300) AS excerpt FROM materials WHERE account=? AND instr(body,?)>0 LIMIT 8'
    : "SELECT id,snippet(materials,3,'','','…',48) AS excerpt FROM materials WHERE account=? AND materials MATCH ? ORDER BY rank LIMIT 8"
  const statement = env.DB.prepare(sql)
  const matches = await (needle.length < 3 ? statement.bind(needle, account, needle) : statement.bind(account, literal)).all()
  const items = new Map(matches.results.map(item => [item.id, item]))
  if (env.VECTORS && env.AI && !items.size) {
    const semantic = await optional(async () => {
      const key = digest('semantic', account, needle)
      const cached = await optional(() => env.CACHE?.get(key, 'json'))
      if (cached) return cached
      const vectors = await embed(env, [needle])
      if (!vectors) return null
      const [vector] = vectors
      const result = await env.VECTORS.query(vector, { namespace: account, topK: 5, returnMetadata: 'all' })
      await optional(() => cacheValue(env, key, result, 3600))
      return result
    })
    for (const match of semantic?.matches ?? []) {
      const info = match.metadata
      if (match.score >= 0.48 && info?.id && !items.has(info.id)) items.set(info.id, info)
    }
  }
  const files = fileList(moodle)
  const results = []
  for (const hit of [...items.values()].slice(0, 8)) {
    const row = await env.DB.prepare('SELECT course,version FROM course_files WHERE id=? AND account=? AND indexed>0')
      .bind(hit.id, account).first()
    if (!row || !names.has(row.course) || (hit.version && hit.version !== row.version)) continue
    // Re-check live module visibility and version before exposing any stored excerpt.
    const current = await optional(() => files.list_course_files(row.course, true), [])
    const file = current.find(f => documentKey(account, row.course, f).version === row.version)
    if (!file) continue
    const excerpt = hit.excerpt ?? await env.DB.prepare('SELECT substr(body,?,420) AS excerpt FROM materials WHERE account=? AND id=?')
      .bind(hit.start + 1, account, hit.id).first('excerpt')
    const url = new URL(moodle.endpoint)
    url.pathname = url.pathname.replace(/webservice\/rest\/server.php$/, 'course/view.php')
    url.search = '?id=' + row.course
    url.hash = 'module-' + file.moduleid
    results.push({ title: file.filename, course_name: names.get(row.course), url: url.href, content: excerpt ?? '' })
  }
  return results
}

export async function cleanup(env) {
  const cutoff = Date.now() - 7 * 86400000
  await env.DB.prepare('DELETE FROM snapshots WHERE updated<?').bind(cutoff).run()
  await env.DB.prepare('DELETE FROM sync_logs WHERE updated<?').bind(cutoff).run()
  const { results } = await env.DB.prepare('SELECT * FROM course_files WHERE seen<? LIMIT 8').bind(cutoff).all()
  for (const row of results) {
    await exclusive(env, row.account, 'catalog:' + row.course, async () => {
      const stale = await env.DB.prepare('SELECT * FROM course_files WHERE id=? AND seen<?').bind(row.id, cutoff).first()
      if (stale) await removeDocument(env, stale)
    })
  }
}
