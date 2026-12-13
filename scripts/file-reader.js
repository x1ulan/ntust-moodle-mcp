import { serve } from '@hono/node-server'
import { createFileReader } from '../server/file-reader.js'

const { MOODLE_FILE_READER_TOKEN, PORT } = process.env
const app = createFileReader(MOODLE_FILE_READER_TOKEN)
serve({ fetch: app.fetch, hostname: '0.0.0.0', port: Number(PORT ?? 8080) }, ({ port }) => {
  console.log(`Moodle file reader listening on port ${port}`)
})
