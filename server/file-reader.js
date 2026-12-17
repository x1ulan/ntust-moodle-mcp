import { renderPages } from './pdf-images.js'
import { Hono } from 'hono'
import { timingSafeEqual } from 'hono/utils/buffer'
import { boundedFileStream, MAX_FILE_BYTES } from './files.js'

function readOptions(header) {
  if (!header || header.length > 1500) return null
  try {
    const { pages } = JSON.parse(header)
    if (pages != null && (typeof pages !== 'string' || pages.length > 1000)) return null
    return { pages }
  } catch {
    return null
  }
}

export function createFileReader(secret) {
  if (!secret) throw new Error('MOODLE_FILE_READER_TOKEN is required')
  const app = new Hono()
  // Bound memory use when several users ask for large PDFs at the same time.
  let busy = false
  app.post('/read', async c => {
    if (!(await timingSafeEqual(c.req.header('authorization') ?? '', `Bearer ${secret}`))) {
      return c.json({ error: 'Authentication required' }, 401)
    }
    const options = readOptions(c.req.header('x-moodle-file-options'))
    if (!options || !c.req.raw.body) return c.json({ error: 'Invalid document request' }, 400)
    if (Number(c.req.header('content-length')) > MAX_FILE_BYTES) return c.json({ error: 'File exceeds 25 MiB' }, 413)
    if (busy) return c.json({ error: 'The file reader is busy. Try again.' }, 503)
    busy = true
    try {
      const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(150_000)])
      const body = boundedFileStream(c.req.raw.body, MAX_FILE_BYTES)
        .pipeThrough(new TransformStream(), { signal })
      const data = new Uint8Array(await new Response(body).arrayBuffer())
      return c.json(await renderPages(data, options.pages))
    } catch (error) {
      const message = error.message.slice(0, 500)
      return c.json({ error: message }, 422)
    } finally {
      busy = false
    }
  })
  return app
}
