import { createHash } from 'node:crypto'
import { parseDocument } from 'htmlparser2'
import { CookieJar } from 'tough-cookie'
import { moodleRequest } from './moodle.js'

const TOKEN_LINK = /moodlemobile:(?:\\?\/){2}token=((?:[A-Za-z0-9+=_-]|\\?\/|%[\da-fA-F]{2})+)/i
const redirects = new Set([301, 302, 303, 307, 308])
const loopback = new Set(['localhost', '127.0.0.1', '[::1]'])
const userAgent = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MoodleMobile 5.1.1 (51100)'

export class LoginRejected extends Error {}

function allowed(url) {
  return !url.username && !url.password && (url.protocol === 'https:' || (url.protocol === 'http:' && loopback.has(url.hostname)))
}

export function siteRoot(value) {
  const url = new URL(value)
  if (!allowed(url)) throw new Error('The Moodle site must use HTTPS')
  const path = url.pathname.replace(/\/webservice\/rest\/server\.php$/, '').replace(/\/+$/, '')
  return url.origin + path
}

export function newPassport() {
  return (crypto.getRandomValues(new Uint32Array(1))[0] / 2 ** 32 * 1000).toFixed(6)
}

export function launchUrl(site, passport) {
  const query = new URLSearchParams({ service: 'moodle_mobile_app', passport, urlscheme: 'moodlemobile' })
  return `${site}/admin/tool/mobile/launch.php?${query}`
}

export function parseTokenLink(text) {
  const raw = decodeURIComponent(text.trim()).replace(/^['"]|['"]$/g, '')
  const encoded = (TOKEN_LINK.exec(raw)?.[1] ?? raw).replace(/\\\//g, '/').replace(/-/g, '+').replace(/_/g, '/')
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw new Error('That does not look like a moodlemobile://token=... link')
  let fields
  try {
    fields = atob(encoded).split(':::')
  } catch {
    throw new Error('Could not decode the token link')
  }
  const [signature, token] = fields
  if (!/^[A-Za-z0-9]+$/.test(token ?? '')) throw new Error('The token link has an unexpected format')
  return { signature, token }
}

export function signatureMatches(site, passport, signature) {
  return createHash('md5').update(site + passport).digest('hex') === signature
}

export async function verifyToken(site, token, fetcher = fetch, signal) {
  const info = await moodleRequest(site + '/webservice/rest/server.php', token, 'core_webservice_get_site_info', {}, fetcher, signal)
  if (!Number.isInteger(info?.userid)) throw new Error('Moodle did not confirm the token belongs to a user')
  return info
}

function elements(root, predicate) {
  const found = []
  function visit(parent) {
    for (const child of parent.children ?? []) {
      if (child.name && predicate(child)) found.push(child)
      visit(child)
    }
  }
  visit(root)
  return found
}

function parsePage(html) {
  const root = parseDocument(html)
  const forms = elements(root, node => node.name === 'form').map(node => ({
    action: node.attribs.action ?? '',
    method: (node.attribs.method || 'get').toUpperCase(),
    fields: elements(node, input => ['input', 'button', 'select', 'textarea'].includes(input.name) && !('disabled' in input.attribs))
      .map(input => ({
        tag: input.name, type: (input.attribs.type || (input.name === 'button' ? 'submit' : 'text')).toLowerCase(),
        name: input.attribs.name ?? '', id: input.attribs.id ?? '', value: input.attribs.value ?? '',
        checked: 'checked' in input.attribs,
      })),
  }))
  const links = elements(root, node => node.name === 'a' && node.attribs.href?.includes('/admin/tool/mobile/launch.php'))
    .map(node => node.attribs.href)
  return { forms, links }
}

function isPassword(field) {
  return field.type === 'password' || (field.tag === 'input' && field.type === 'text' &&
    (/passw(or)?d|^pwd$/i.test(field.name) || /passw(or)?d/i.test(field.id)))
}

function formData(form, overrides = []) {
  const body = new URLSearchParams()
  let submitAdded = false
  for (const field of form.fields) {
    if (!field.name || ['file', 'reset', 'button', 'image'].includes(field.type)) continue
    if (['checkbox', 'radio'].includes(field.type) && !field.checked) continue
    if (field.type === 'submit') {
      if (!submitAdded) body.set(field.name, field.value)
      submitAdded = true
    } else if (!body.has(field.name)) {
      body.set(field.name, field.value)
    }
  }
  for (const [key, value] of overrides) body.set(key, value)
  return body
}

export async function ssoLogin(site, passport, { username, password, fetcher = fetch, signal = AbortSignal.timeout(22_000) }) {
  const jar = new CookieJar()
  async function go(source, body) {
    let url = new URL(source)
    for (let index = 0; index < 20; index++) {
      if (!allowed(url)) throw new Error('Refusing to continue Moodle sign-in over an insecure connection')
      const headers = new Headers({
        'User-Agent': userAgent, Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-TW,zh;q=0.9,en-US;q=0.8,en;q=0.7',
      })
      const cookie = jar.getCookieStringSync(url)
      if (cookie) headers.set('Cookie', cookie)
      let response
      try {
        response = await fetcher(url, { headers, method: body ? 'POST' : 'GET', body, redirect: 'manual', signal })
      } catch {
        throw new Error('Network error during Moodle sign-in')
      }
      const cookies = response.headers.getSetCookie?.() ?? response.headers.getAll?.('Set-Cookie') ?? []
      for (const value of cookies) jar.setCookieSync(value, url, { ignoreError: true })
      const location = response.headers.get('location')
      if (!location || !redirects.has(response.status)) return { url, html: await response.text() }
      await response.body?.cancel()
      if (location.toLowerCase().startsWith('moodlemobile://')) return { link: location }
      const target = new URL(location, url)
      if (response.status === 307 || response.status === 308) {
        if (body && target.origin !== url.origin) throw new Error('The login page tried to resend the form to another site')
      } else {
        body = undefined
      }
      url = target
    }
    throw new Error('Too many redirects during Moodle sign-in')
  }

  let page = await go(launchUrl(site, passport))
  let sentCredentials = false
  for (let index = 0; index < 12; index++) {
    const link = page.link ?? TOKEN_LINK.exec(page.html ?? '')?.[0]
    if (link) return link
    const { forms, links } = parsePage(page.html)
    const login = forms.find(form => form.fields.some(isPassword))
    const bridges = forms.filter(form => form.method === 'POST' && form.fields.length &&
      form.fields.every(field => ['hidden', 'submit'].includes(field.type)))
    const bridge = bridges.find(form => new URL(form.action, page.url).origin === new URL(site).origin) ?? bridges[0]
    if (login) {
      if (sentCredentials) throw new LoginRejected('Check the username and password or complete the CAPTCHA in a browser.')
      const action = new URL(login.action, page.url)
      if (login.method !== 'POST' || !allowed(action)) throw new Error('The SSO login form must submit over HTTPS using POST')
      if (login.fields.some(field => /captcha/i.test(field.name))) throw new LoginRejected('Complete the CAPTCHA in a browser.')
      const passwordField = login.fields.find(field => field.name && isPassword(field))?.name
      const candidates = login.fields.filter(field => field.name && field.tag === 'input' &&
        ['text', 'email', 'tel', 'number'].includes(field.type) && !isPassword(field))
      const usernameField = (candidates.find(field => /user|account|login|email|mail|id/i.test(field.name)) ?? candidates[0])?.name
      if (!usernameField || !passwordField) throw new Error('Could not find the username and password fields')
      page = await go(action, formData(login, [[usernameField, username], [passwordField, password]]))
      sentCredentials = true
    } else if (bridge) {
      page = await go(new URL(bridge.action, page.url), formData(bridge))
    } else if (links.length) {
      page = await go(new URL(links[0], page.url))
    } else {
      if (sentCredentials && /captcha|invalid credentials|incorrect password|interaction_required/i.test(page.html)) {
        throw new LoginRejected('The site rejected the sign-in or requires an interactive step.')
      }
      throw new Error(`Unexpected sign-in page at ${page.url.origin}${page.url.pathname}. Use the browser sign-in.`)
    }
  }
  throw new Error('Moodle sign-in did not finish. Use the browser sign-in.')
}

export async function loginWithPassword(site, username, password, fetcher = fetch) {
  const passport = newPassport()
  const signal = AbortSignal.timeout(22_000)
  const link = await ssoLogin(site, passport, { username, password, fetcher, signal })
  const { signature, token } = parseTokenLink(link)
  if (!signatureMatches(site, passport, signature)) throw new Error('The login response did not match the current Moodle sign-in')
  const info = await verifyToken(site, token, fetcher, signal)
  return { token, info }
}
