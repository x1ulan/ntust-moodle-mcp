import { createHash } from 'node:crypto'
import { LoginRejected, loginWithPassword, siteRoot } from './login.js'

const FIVE_MINUTES = 5 * 60_000
const RETRY_AFTER = 15 * 60_000

function failure(code, message) {
  return Response.json({ code, message }, { status: 503 })
}

export class MoodleAuth {
  constructor(state, env) {
    this.state = state
    this.env = env
  }

  async fetch(request) {
    if (request.method !== 'POST' || new URL(request.url).pathname !== '/token') return new Response(null, { status: 404 })
    const { stale } = await request.json()
    const { MOODLE_URL, MOODLE_SSO_USERNAME: username, MOODLE_SSO_PASSWORD: password } = this.env
    if (!username || !password) return failure('login_failed', 'Configure both SSO credential secrets.')

    let site
    try {
      site = siteRoot(MOODLE_URL)
    } catch {
      return failure('login_failed', 'Configure the Moodle site URL.')
    }
    const fingerprint = createHash('sha256').update([site, username, password].join('\0')).digest('hex')
    // Sign-in has a 22-second deadline, below the Durable Object concurrency gate's 30-second limit.
    return this.state.blockConcurrencyWhile(async () => {
      const storage = this.state.storage
      const record = (await storage.get('login')) ?? {}
      const sameCredentials = record.fingerprint === fingerprint
      if (sameCredentials && record.token && record.token !== stale) return Response.json({ token: record.token })
      if (sameCredentials && record.rejected) {
        return failure('login_rejected', 'Moodle rejected these credentials. Update the SSO secrets or use a browser token.')
      }
      const now = Date.now()
      if (sameCredentials && record.retryAt > now) {
        return failure('login_failed', `Automatic sign-in will retry in about ${Math.ceil((record.retryAt - now) / 60_000)} minute(s).`)
      }
      if (sameCredentials && record.attemptedAt + FIVE_MINUTES > now) {
        return failure('login_too_soon', 'Moodle still rejected the refreshed token. Check access to the mobile web service.')
      }

      const attempt = { fingerprint, attemptedAt: now }
      // Record the cooldown before contacting the SSO server so it survives an interrupted login.
      await storage.put('login', { ...attempt, retryAt: now + RETRY_AFTER })
      try {
        const { token } = await loginWithPassword(site, username, password)
        await storage.put('login', { ...attempt, token })
        return Response.json({ token })
      } catch (error) {
        if (error instanceof LoginRejected) {
          await storage.put('login', { ...attempt, rejected: true })
          return failure('login_rejected', error.message)
        }
        return failure('login_failed', `Automatic sign-in failed. ${error.message}`)
      }
    })
  }
}
