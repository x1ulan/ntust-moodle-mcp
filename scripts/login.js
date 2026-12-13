import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { parseArgs } from 'node:util'
import { Writable } from 'node:stream'
import { launchUrl, loginWithPassword, newPassport, parseTokenLink, signatureMatches, siteRoot, verifyToken } from '../server/login.js'

async function prompt(label, hidden = false) {
  if (!process.stdin.isTTY) throw new Error('Run the login helper from a terminal.')
  let muted = false
  const output = new Writable({
    write(chunk, encoding, done) {
      if (!muted) process.stderr.write(chunk, encoding)
      done()
    },
  })
  const input = createInterface({ input: process.stdin, output, terminal: true })
  const controller = new AbortController()
  input.on('SIGINT', () => controller.abort())
  try {
    if (hidden) process.stderr.write(label)
    muted = hidden
    return await input.question(hidden ? '' : label, { signal: controller.signal })
  } finally {
    input.close()
    if (hidden) process.stderr.write('\n')
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    site: { type: 'string' }, sso: { type: 'boolean' }, 'token-file': { type: 'string' }, help: { type: 'boolean' },
  } })
  if (values.help) {
    console.log('npm run login -- --site https://moodle.example.edu [--sso] [--token-file path]')
    return
  }
  const value = values.site ?? process.env.MOODLE_URL
  if (!value) throw new Error('Pass --site https://moodle.example.edu or set MOODLE_URL.')
  const site = siteRoot(value)
  const target = values['token-file'] ?? process.env.MOODLE_TOKEN_FILE ?? join(homedir(), '.config/moodle-mcp/token.json')
  let token
  let info
  if (values.sso) {
    const username = (await prompt('Username: ')).trim()
    const password = await prompt('Password (hidden): ', true)
    const result = await loginWithPassword(site, username, password)
    token = result.token
    info = result.info
  } else {
    const passport = newPassport()
    console.log(`Open the browser developer console, then visit:\n\n${launchUrl(site, passport)}\n\nSign in and copy the moodlemobile://token=... link from the console.`)
    const parsed = parseTokenLink(await prompt('Moodle app link (hidden): ', true))
    if (!signatureMatches(site, passport, parsed.signature)) {
      console.error('The link came from a different login attempt or site address. Checking it with Moodle.')
    }
    token = parsed.token
    info = await verifyToken(site, token)
  }
  const path = target.startsWith('~/') ? join(homedir(), target.slice(2)) : target
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = join(dirname(path), '.token-' + crypto.randomUUID())
  try {
    const record = {
      site, token, userid: info.userid, username: info.username, fullname: info.fullname,
      sitename: info.sitename, obtained_at: Math.floor(Date.now() / 1000),
    }
    await writeFile(temporary, JSON.stringify(record, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true })
  }
  console.log(`Saved a token for ${info.username ?? info.userid} to ${path}`)
}

main().catch(error => {
  console.error(error.name === 'AbortError' ? 'Cancelled.' : error.message)
  process.exitCode = error.name === 'AbortError' ? 130 : 1
})
