import { WorkerEntrypoint } from 'cloudflare:workers'
import worker from './index.js'
import { openCourseFile } from './files.js'
import { createMoodleClient } from './moodle.js'

export { MoodleAuth, MoodleCoordinator } from './index.js'

// Browser Run receives a private Fetcher limited to the file already selected by Moodle.
// This named entrypoint has no public route.
export class PdfSource extends WorkerEntrypoint {
  async fetch(request) {
    const url = new URL(request.url)
    if (request.method !== 'GET' || url.hostname !== 'pdf.moodle.test') return new Response(null, { status: 403 })
    if (url.pathname === '/source') {
      const moodle = createMoodleClient(this.env, undefined, request.signal)
      const stream = await openCourseFile(moodle, this.ctx.props.file)
      return new Response(stream, { headers: { 'Content-Type': 'application/pdf', 'Cache-Control': 'no-store' } })
    }
    if (!url.pathname.startsWith('/pdf/')) return new Response(null, { status: 404 })
    return this.env.ASSETS.fetch(request)
  }
}

export default {
  ...worker,
  fetch(request, env, ctx) {
    const pdfSource = file => ctx.exports.PdfSource({ props: { file } })
    return worker.fetch(request, { ...env, pdfSource }, ctx)
  },
}
