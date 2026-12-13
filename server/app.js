import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { timingSafeEqual } from 'hono/utils/buffer'
import { courseTools } from './courses.js'
import { downloadLink, registerDownloads } from './downloads.js'
import { fileTools } from './files.js'
import { createMoodleClient } from './moodle.js'
import { overviewTools } from './overview.js'
import { planningTools } from './planning.js'
import toolList from './tools.json' with { type: 'json' }

const definitions = new Map(toolList.map(tool => [tool.name, tool]))

function matches(value, schema) {
  if (schema.anyOf) return schema.anyOf.some(alternative => matches(value, alternative))
  if (schema.type === 'null') return value === null
  if (schema.type === 'integer') return Number.isSafeInteger(value)
  if (schema.type === 'array') return Array.isArray(value) && value.every(item => matches(item, schema.items))
  return typeof value === schema.type
}

function argumentValues(definition, input) {
  const schema = definition.inputSchema
  return Object.entries(schema.properties).map(([name, property]) => {
    if (!Object.hasOwn(input, name)) {
      if (schema.required?.includes(name)) throw new Error(`Missing argument: ${name}`)
      return property.default
    }
    const value = input[name]
    if (!matches(value, property)) throw new Error(`Invalid argument: ${name}`)
    return value
  })
}

function toolError(message) {
  return { isError: true, content: [{ type: 'text', text: message }] }
}

function toolResult(definition, result) {
  if (definition.name === 'read_course_file') return { content: result }
  const values = Array.isArray(result) ? result : [result]
  const structuredContent = Array.isArray(result) ? { result } : result
  return { structuredContent, content: values.map(value => ({ type: 'text', text: JSON.stringify(value, null, 2) })) }
}

export function createApp({ fetcher = (...args) => fetch(...args), clock = () => Date.now() } = {}) {
  const app = new Hono()
  registerDownloads(app, { fetcher, clock })

  app.use('/mcp', async (c, next) => {
    const origin = c.req.header('origin')
    const requestOrigin = new URL(c.req.url).origin
    if (origin !== undefined && origin !== requestOrigin && origin !== c.env.MCP_ALLOWED_ORIGIN) {
      return c.text('Invalid Origin', 403)
    }
    const secret = c.env.MCP_ACCESS_TOKEN
    if (!secret) return c.text('The MCP_ACCESS_TOKEN secret is required', 503)
    const authorization = c.req.header('authorization') ?? ''
    if (!(await timingSafeEqual(authorization, `Bearer ${secret}`))) {
      return c.text('Authentication required', 401, { 'WWW-Authenticate': 'Bearer' })
    }
    await next()
    c.header('Cache-Control', 'no-store')
  })

  app.post('/mcp', bodyLimit({ maxSize: 256 * 1024 }), async c => {
    const server = new Server({ name: 'moodle-mcp', version: '0.3.0' }, { capabilities: { tools: {} } })
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true })
    server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: toolList }))
    server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
      const { name, arguments: input = {} } = params
      const definition = definitions.get(name)
      if (!definition) return toolError(`Unknown tool: ${name}`)
      try {
        const args = argumentValues(definition, input)
        const requestSignal = AbortSignal.any([c.req.raw.signal, signal])
        const moodle = createMoodleClient(c.env, fetcher, requestSignal)
        const now = Math.floor(clock() / 1000)
        const courses = courseTools(moodle, now)
        const url = c.env.MOODLE_FILE_READER_URL
        const secret = c.env.MOODLE_FILE_READER_TOKEN
        const { selectFile, ...readers } = fileTools(moodle, courses.rawCourse, url && secret ? { url, secret } : null)
        const tools = {
          ...courses, ...overviewTools(courses, now), ...planningTools(courses, now),
          ...readers,
          async get_course_file_download(courseid, moduleid, filename, filepath) {
            const file = await selectFile(courseid, moduleid, filename, filepath)
            return downloadLink(c, file, courseid, now)
          },
        }
        return toolResult(definition, await tools[name](...args))
      } catch (error) {
        return toolError(error.message)
      }
    })

    try {
      await server.connect(transport)
      return await transport.handleRequest(c.req.raw)
    } finally {
      await server.close()
    }
  })

  app.all('/mcp', c => c.body(null, 405, { Allow: 'POST' }))
  return app
}
