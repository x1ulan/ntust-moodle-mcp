import assert from 'node:assert/strict'
import test from 'node:test'
import { MoodleAuth } from '../server/auth.js'
import { LoginRejected, parseTokenLink, siteRoot, ssoLogin } from '../server/login.js'

const site = 'https://moodle.example.test'
const credentials = { username: 'student', password: 'mock-password' }
const form = '<form method="POST" action="/login"><input name="Account"><input name="Password"></form>'

test('browser token links discard the private token and accept URL-encoded or escaped links', () => {
  const payload = btoa('signature:::moodleToken:::privateToken')
  const link = 'moodlemobile://token=' + payload
  for (const variant of [payload, link, encodeURIComponent(link), link.replaceAll('/', '\\/')]) {
    assert.deepEqual(parseTokenLink(variant), { signature: 'signature', token: 'moodleToken' })
  }
  assert.throws(() => parseTokenLink('%invalid'))
  assert.throws(() => siteRoot('http://moodle.example.test'), /HTTPS/)
  assert.equal(siteRoot(site + '/campus/webservice/rest/server.php'), site + '/campus')
})

test('SSO refuses redirects that would replay the password to a different site', async () => {
  let calls = 0
  await assert.rejects(() => ssoLogin(site, '100.000000', {
    ...credentials,
    fetcher: async (url, { body }) => {
      calls++
      if (!body) return new Response(form)
      assert.equal(url.origin, site)
      assert.equal(body.get('Password'), credentials.password)
      return new Response(null, { status: 307, headers: { location: 'https://untrusted.example.test/collect' } })
    },
  }), /resend the form/)
  assert.equal(calls, 2)
})

test('SSO posts hidden OIDC fields back to Moodle and detects rejected sign-ins', async () => {
  const redirected = await ssoLogin(site, '100.000000', {
    ...credentials,
    fetcher: async (url, { body }) => {
      if (url.pathname.endsWith('/launch.php')) return new Response(form)
      if (url.pathname === '/login') {
        assert.equal(body.get('Account'), credentials.username)
        return new Response('<form action="/bridge" method="post"><input type="hidden" name="code" value="oidc-code"></form>')
      }
      assert.equal(body.get('code'), 'oidc-code')
      return new Response(null, { status: 302, headers: { location: 'moodlemobile://token=abc123' } })
    },
  })
  assert.equal(redirected, 'moodlemobile://token=abc123')
  await assert.rejects(() => ssoLogin(site, '100.000000', {
    ...credentials, fetcher: async () => new Response(form),
  }), LoginRejected)
})

test('a password rejection persists across Durable Object instances', async t => {
  const state = new Map()
  const stub = {
    storage: { get: key => state.get(key), put: (key, value) => state.set(key, value) },
    blockConcurrencyWhile: callback => callback(),
  }
  const bindings = { MOODLE_URL: site + '/webservice/rest/server.php', MOODLE_SSO_USERNAME: credentials.username, MOODLE_SSO_PASSWORD: credentials.password }
  let submissions = 0
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    if (options.method === 'POST') submissions++
    return new Response(form)
  })
  const lookup = () => new MoodleAuth(stub, bindings).fetch(new Request('https://auth.internal/token', {
    method: 'POST', body: JSON.stringify({ stale: null }),
  }))
  assert.equal((await (await lookup()).json()).code, 'login_rejected')
  assert.equal((await (await lookup()).json()).code, 'login_rejected')
  assert.equal(submissions, 1)
})
