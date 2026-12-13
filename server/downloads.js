import { Buffer } from 'node:buffer'
import { courseTools } from './courses.js'
import { fileTools, LARGE_FILE_TIMEOUT_MS, MAX_DOWNLOAD_BYTES, openCourseFile } from './files.js'
import { createMoodleClient } from './moodle.js'

const LINK_SECONDS = 5 * 60
const encoder = new TextEncoder()

async function signingKey(secret) {
  return crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
}

function signatureInput(url, ticket) {
  return encoder.encode(`moodle-mcp/download/v1\n${url.origin}\n${ticket}`)
}

export async function downloadLink(c, file, courseid, now) {
  if (file.metadata.filesize > MAX_DOWNLOAD_BYTES) throw new Error('File is larger than the 512 MiB download limit')
  const { moduleid, filename, filepath, filesize, timemodified } = file.metadata
  const expires = now + LINK_SECONDS
  // Include the file version so replacement does not silently change a signed link.
  const ticket = Buffer.from(JSON.stringify([expires, courseid, moduleid, filename, filepath, filesize, timemodified])).toString('base64url')
  const url = new URL('/download', c.req.url)
  const key = await signingKey(c.env.MCP_ACCESS_TOKEN)
  const signature = await crypto.subtle.sign('HMAC', key, signatureInput(url, ticket))
  url.searchParams.set('ticket', ticket)
  url.searchParams.set('signature', Buffer.from(signature).toString('base64url'))
  return { url: url.href, filename, filesize, expires_at: new Date(expires * 1000).toISOString() }
}

function disposition(filename) {
  const safe = filename.toWellFormed().replace(/[\\/\u0000-\u001f\u007f]/g, '_')
  const ascii = safe.replace(/[^\x20-\x7e]|["%]/g, '_')
  const utf8 = encodeURIComponent(safe).replace(/['()*]/g, character => '%' + character.charCodeAt(0).toString(16))
  return `attachment; filename="${ascii}"; filename*=UTF-8''${utf8}`
}

export function registerDownloads(app, { fetcher, clock }) {
  app.get('/download', async c => {
    c.header('Cache-Control', 'private, no-store')
    c.header('Referrer-Policy', 'no-referrer')
    c.header('X-Content-Type-Options', 'nosniff')
    const url = new URL(c.req.url)
    const ticket = url.searchParams.get('ticket')
    const signature = url.searchParams.get('signature')
    const secret = c.env.MCP_ACCESS_TOKEN
    if (!secret || !ticket || ticket.length > 8192 || !/^[\w-]+$/.test(ticket) || !/^[\w-]{43}$/.test(signature ?? '')) {
      return c.text('Invalid or expired download link', 403)
    }
    const key = await signingKey(secret)
    if (!(await crypto.subtle.verify('HMAC', key, Buffer.from(signature, 'base64url'), signatureInput(url, ticket)))) {
      return c.text('Invalid or expired download link', 403)
    }
    const [expires, courseid, moduleid, filename, filepath, filesize, timemodified] = JSON.parse(Buffer.from(ticket, 'base64url').toString())
    const now = Math.floor(clock() / 1000)
    if (expires <= now) return c.text('Invalid or expired download link', 403)
    try {
      const moodle = createMoodleClient(c.env, fetcher, c.req.raw.signal)
      const { rawCourse } = courseTools(moodle, now)
      const file = await fileTools(moodle, rawCourse).selectFile(courseid, moduleid, filename, filepath)
      if (file.metadata.filesize !== filesize || file.metadata.timemodified !== timemodified) {
        return c.text('The source file has changed. Request a new download link.', 409)
      }
      const body = await openCourseFile(moodle, file, MAX_DOWNLOAD_BYTES, LARGE_FILE_TIMEOUT_MS)
      return c.body(body, 200, {
        'Content-Disposition': disposition(filename),
        'Content-Type': 'application/octet-stream',
        ...(filesize ? { 'Content-Length': String(filesize) } : {}),
      })
    } catch {
      return c.text('Could not download this file from Moodle', 502)
    }
  })
}
