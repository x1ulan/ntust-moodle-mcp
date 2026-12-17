import { digest, downloadLifetime } from './cache.js'
import { courseFiles, openCourseFile } from './files.js'
import { createMoodleClient } from './moodle.js'

function ticket(env, token, action, grant = {}) {
  const stub = env.COORDINATOR.getByName('download:' + digest(token))
  return stub.fetch('https://coordinator.internal/' + action, {
    method: 'POST', body: JSON.stringify({ grant }),
  })
}

export async function issueDownload(moodle, request, reader, courseid, ...selector) {
  const origin = new URL(request.url)
  if (origin.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname)) {
    throw new Error('Downloads require HTTPS')
  }
  const { metadata } = await reader.original(courseid, ...selector)
  const { moduleid, filename, filepath, filesize, timemodified, mimetype } = metadata
  const token = crypto.randomUUID()
  const response = await ticket(moodle.env, token, 'issue', {
    account: await moodle.account(), courseid, moduleid, filename, filepath, filesize, timemodified,
  })
  if (!response.ok) throw new Error('Could not issue download link')
  return {
    filename, mime_type: mimetype || 'application/octet-stream', size_bytes: filesize,
    download_url: new URL('/download/' + token, origin).href, expires_in: downloadLifetime, original_file: true,
  }
}

export async function download(c, fetcher) {
  const token = c.req.param('token')
  c.header('Cache-Control', 'private, no-store')
  c.header('Referrer-Policy', 'no-referrer')
  if (c.req.method !== 'GET') return c.body(null, 405, { Allow: 'GET' })
  if (!c.env.COORDINATOR || !c.env.MCP_ACCESS_TOKEN || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(token)) {
    return c.body(null, 404)
  }
  try {
    const response = await ticket(c.env, token, 'redeem')
    if (!response.ok) return c.text('Download expired or already used', 410)
    const grant = await response.json()
    const moodle = createMoodleClient(c.env, fetcher, c.req.raw.signal)
    if (await moodle.account() !== grant.account) return c.body(null, 403)
    const file = await courseFiles(moodle).original(grant.courseid, grant.moduleid, grant.filename, grant.filepath)
    if (file.metadata.timemodified !== grant.timemodified || file.metadata.filesize !== grant.filesize) {
      return c.text('File changed. Request a new link.', 409)
    }
    const stream = await openCourseFile(moodle, file)
    const encoded = encodeURIComponent(grant.filename).replace(/['()*]/g, ch => '%' + ch.charCodeAt(0).toString(16))
    return c.body(stream, 200, {
      'Content-Disposition': "attachment; filename*=UTF-8''" + encoded,
      'Content-Type': 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
    })
  } catch {
    return c.text('Download unavailable. Request a new link.', 502)
  }
}
