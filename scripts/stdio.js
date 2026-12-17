import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { createServer } from '../server/app.js'
import { MoodleAuth } from '../server/auth.js'
import { siteRoot } from '../server/login.js'
import { renderPages } from '../server/pdf-images.js'

// stdout is reserved for newline-delimited MCP messages.
console.log = console.error
const env = { ...process.env }
const tokenPath = (env.MOODLE_TOKEN_FILE || '~/.config/moodle-mcp/token.json').replace(/^~\//, homedir() + '/')

async function save(path, data) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = path + '.' + crypto.randomUUID()
  await writeFile(temporary, data, { flag: 'wx', mode: 0o600 })
  await rename(temporary, path)
}

if (env.MOODLE_SSO_USERNAME && env.MOODLE_SSO_PASSWORD) {
  const path = tokenPath + '.sso'
  let pending = Promise.resolve()
  const auth = new MoodleAuth({
    storage: {
      async get() {
        try {
          return JSON.parse(await readFile(path, 'utf8'))
        } catch (error) {
          if (error.code !== 'ENOENT') throw error
        }
      },
      put: (_, record) => save(path, JSON.stringify(record)),
    },
    blockConcurrencyWhile(operation) {
      const result = pending.then(operation)
      pending = result.catch(() => {})
      return result
    },
  }, env)
  env.MOODLE_AUTH = { getByName: () => ({ fetch: (url, init) => auth.fetch(new Request(url, init)) }) }
} else if (!env.MOODLE_TOKEN) {
  env.readToken = async () => {
    const record = JSON.parse(await readFile(tokenPath, 'utf8'))
    if (record.site && siteRoot(record.site) !== siteRoot(env.MOODLE_URL)) throw new Error('Token belongs to another Moodle site')
    return record.token
  }
}
if (env.MOODLE_MCP_DEBUG_DIR) {
  env.MOODLE_DEBUG = { put: (name, data) => save(join(env.MOODLE_MCP_DEBUG_DIR, name), data) }
}
await createServer({ env, renderPages }).connect(new StdioServerTransport())
