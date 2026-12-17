import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { Miniflare, convertV4MiniflareOptions } from 'miniflare'
import { createMoodleClient } from '../server/moodle.js'
import { searchIndex } from '../server/library.js'
import { scheduled, queue } from '../server/sync.js'
import { simplePdf } from './fixtures.js'

test('sync, deduplication, indexing, search, revocation and retries', async t => {
  const runtime = new Miniflare(convertV4MiniflareOptions({ workers: [{
    name: 'storage',
    modules: true, script: 'export default {fetch(){return new Response()}}',
    d1Databases: ['DB'], r2Buckets: ['DOCUMENTS'],
  }] }))
  t.after(() => runtime.dispose())
  const DB = await runtime.getD1Database('DB')
  const migration = await readFile('migrations/0001_moodle.sql', 'utf8')
  for (const sql of migration.split(';').filter(s => s.trim())) await DB.prepare(sql).run()
  const pending = []
  const vectors = new Map()
  const pdf = simplePdf()
  let conversions = 0
  let duplicate = false
  const longText = 'Dynamic programming 動態規劃\n\n' + 'abc '.repeat(35001) + '\n\nEndOfLecture'
  const env = {
    MOODLE_URL: 'https://example.test/webservice/rest/server.php', MOODLE_TOKEN: 'private',
    DB, DOCUMENTS: await runtime.getR2Bucket('DOCUMENTS'),
    JOBS: { sendBatch: async messages => pending.push(...messages.map(item => item.body)) },
    AI: {
      async toMarkdown() {
        conversions++
        return { format: 'markdown', data: longText }
      },
      async run(model, input) {
        assert.equal(model, '@cf/baai/bge-m3')
        return { data: input.text.map(() => Array(1024).fill(0.1)) }
      },
    },
    VECTORS: {
      async upsert(entries) { for (const item of entries) vectors.set(item.id, item) },
      async deleteByIds(ids) { for (const id of ids) vectors.delete(id) },
      async query(_, options) {
        const matches = [...vectors.values()].filter(v => v.namespace === options.namespace)
        return { matches: matches.map(v => ({ ...v, score: 0.9 })) }
      },
    },
  }
  let visible = true
  let updated = 42
  let user = 7
  const courses = [{ id: 88, fullname: 'Algorithms' }, { id: 89, enddate: 1 }]
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.pathname.includes('pluginfile')) {
      assert.ok(url.pathname.endsWith('/lecture.pdf'))
      return new Response(pdf)
    }
    switch (url.searchParams.get('wsfunction')) {
      case 'core_webservice_get_site_info': return Response.json({ userid: user })
      case 'core_enrol_get_users_courses': return Response.json(courses)
      case 'mod_assign_get_assignments': return Response.json({ courses: [{ id: 88, assignments: [{ id: 1, name: 'Essay', duedate: Math.floor(Date.now()/1000) + 3600 }] }] })
      case 'mod_assign_get_submission_status': return Response.json({ lastattempt: { teamsubmission: { status: 'submitted' } } })
      case 'core_course_get_contents': return Response.json([{ name: 'Chapter 2', modules: [{
        id: 2, uservisible: visible, name: 'Slides', modname: 'resource', contents: [{
          type: 'file', filename: 'lecture.pdf', filesize: pdf.length, timemodified: updated,
          fileurl: 'https://example.test/webservice/pluginfile.php/lecture.pdf?token=secret',
        }, ...(duplicate ? [{
          type: 'file', filename: 'lecture.pdf', filesize: pdf.length, timemodified: updated + 1,
          fileurl: 'https://example.test/webservice/pluginfile.php/different.pdf',
        }] : [])],
      }] }])
      default: return new Response(null, { status: 503 })
    }
  })
  async function consume(body, expectRetry = false) {
    let outcome
    await queue({ messages: [{
      body, attempts: 1, ack() { outcome = 'ack' }, retry() { outcome = 'retry' },
    }] }, env)
    assert.equal(outcome, expectRetry ? 'retry' : 'ack', body.type)
  }
  await scheduled({ scheduledTime: 0 }, env)
  assert.deepEqual(pending.map(job => job.type), ['assignments', 'news', 'events', 'grades', 'courses', 'cleanup'])
  await consume(pending[3], true)
  await consume(pending[4])
  assert.deepEqual(pending.filter(j => j.type === 'catalog').map(j => j.course), [88])
  const scan = pending.at(-1)
  await consume(scan)
  const file = pending.at(-1)
  assert.equal(file.type, 'file')
  assert.doesNotMatch(JSON.stringify(file), /lecture|secret|private/)
  await DB.prepare(`INSERT INTO course_files(id,account,course,version,metadata,seen,vectors)
    VALUES ('reserved','other',0,'v','{}',0,3906)`).run()
  // A stale job must not extract the replacement even when its name and size match.
  updated++
  await consume(file)
  assert.equal(conversions, 0)
  updated--
  // Two matching names would make a second name-based selection ambiguous.
  duplicate = true
  await consume(file)
  duplicate = false
  const body = await DB.prepare('SELECT body FROM materials WHERE id=?').bind(file.id).first('body')
  assert.ok(body === longText, 'index retains blank lines and text beyond the MCP reply limit')
  assert.equal(vectors.size, 0)
  assert.equal((await searchIndex(createMoodleClient(env), 'Dynamic', courses)).length, 1)
  await DB.prepare("DELETE FROM course_files WHERE id='reserved'").run()
  await consume(scan)
  assert.equal(pending.at(-1).id, file.id)
  await consume(pending.at(-1))
  await consume(file)
  assert.equal(conversions, 1)
  assert.equal(vectors.size, 12)
  const last = vectors.get(file.version + '-11')
  assert.ok(longText.slice(last.metadata.start, last.metadata.start + 1200).includes('EndOfLecture'))
  const search = query => searchIndex(createMoodleClient(env), query, courses)
  assert.equal((await search('optimization'))[0].title, 'lecture.pdf')
  const index = env.VECTORS
  env.VECTORS = null
  assert.match((await search('動態規劃'))[0].content, /Dynamic/)
  assert.match((await search('規劃'))[0].content, /Dynamic/)
  env.VECTORS = index
  user++
  assert.deepEqual(await search('Dynamic'), [])
  user--
  visible = false
  assert.deepEqual(await search('Dynamic'), [])
  visible = true
  updated++
  assert.deepEqual(await search('Dynamic'), [])
  await consume(scan)
  assert.equal(vectors.size, 0)
  assert.deepEqual(await search('Dynamic'), [])
  await consume(pending.at(-1))
  assert.equal(conversions, 2)
  await consume(pending[0])
  const statuses = pending.at(-1)
  assert.deepEqual(statuses.ids, [1])
  await consume(statuses)
  await consume(pending[0])
  assert.equal(pending.at(-1), statuses)
  assert.doesNotMatch(JSON.stringify((await DB.prepare('SELECT payload FROM snapshots').all()).results), /secret|private/)
})
