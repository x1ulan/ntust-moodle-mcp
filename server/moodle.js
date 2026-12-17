import { digest, snapshots } from './cache.js'
export class MoodleError extends Error {
  constructor(code, message, operation) {
    super(`Moodle API error [${code}] in ${operation}: ${message}`)
    this.code = code
  }
}

const expired = new Set(['invalidtoken', 'invalidtokenexpired'])

export function moodleUrl(value) {
  const url = new URL(value)
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  if ((url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) ||
      url.username || url.password || !url.pathname.endsWith('/webservice/rest/server.php')) {
    throw new Error('MOODLE_URL must point to the Moodle REST endpoint over HTTPS')
  }
  return url
}

export function arrayParams(name, values) {
  return Object.fromEntries(values.map((value, index) => [`${name}[${index}]`, value]))
}

export async function moodleRequest(endpoint, token, operation, params, fetcher = fetch, signal) {
  const url = new URL(endpoint)
  url.searchParams.set('wsfunction', operation)
  url.searchParams.set('moodlewsrestformat', 'json')
  let response
  try {
    response = await fetcher(url, {
      method: 'POST',
      body: new URLSearchParams({ ...params, wstoken: token }),
      redirect: 'manual',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
    })
  } catch {
    throw new MoodleError('network_error', 'Network request failed.', operation)
  }
  if (!response.ok) {
    await response.body?.cancel()
    throw new MoodleError('http_error', `HTTP ${response.status}`, operation)
  }
  let data
  try {
    data = await response.json()
  } catch {
    throw new MoodleError('invalid_response', 'Moodle did not return valid JSON.', operation)
  }
  if (data?.errorcode || data?.exception) {
    const code = data.errorcode || 'unknown'
    const message = expired.has(code) ? 'The Moodle token is invalid or has expired. Update MOODLE_TOKEN.' : data.message
    throw new MoodleError(code, message, operation)
  }
  return data
}

export function createMoodleClient(env, fetcher = (...args) => fetch(...args), signal, refresh = false, aggregate = false) {
  const endpoint = moodleUrl(env.MOODLE_URL)
  const automatic = Boolean(env.MOODLE_SSO_USERNAME && env.MOODLE_SSO_PASSWORD)
  const cache = new Map()
  let current
  async function renew(stale) {
    if (!env.MOODLE_AUTH) throw new Error('Automatic sign-in requires the MOODLE_AUTH binding')
    const response = await env.MOODLE_AUTH.getByName('moodle-account').fetch('https://auth.internal/token', {
      method: 'POST',
      body: JSON.stringify({ stale }),
    })
    const data = await response.json()
    if (!response.ok) throw new MoodleError(data.code, data.message, 'auto_login')
    return data.token
  }
  function token() {
    current ??= automatic ? renew(null) : Promise.resolve(env.MOODLE_TOKEN || env.readToken?.())
    return current.then(value => {
      if (!value) throw new MoodleError('no_token', 'Set the MOODLE_TOKEN secret.', 'authentication')
      return value
    })
  }
  const metrics = { hits: 0, requests: 0 }
  let scope
  function account() {
    scope ??= api('core_webservice_get_site_info').then(info => {
      if (!info.userid) throw new Error('Missing Moodle account identifier')
      return digest(endpoint.href, info.userid)
    })
    return scope
  }
  const cached = snapshots(env, account, refresh, metrics, aggregate)
  async function request(operation, params, scope, key) {
    metrics.requests++
    const initial = await token()
    try {
      if (scope && env.COORDINATOR) {
        const response = await env.COORDINATOR.getByName(scope).fetch('https://coordinator.internal/read', {
          method: 'POST', body: JSON.stringify({ key, operation, params, token: initial, endpoint: endpoint.href }),
        })
        if (!response.ok) throw new MoodleError('busy', 'Too many concurrent Moodle requests', operation)
        const result = await response.json()
        if (result.error) throw new MoodleError(result.error, result.message, operation)
        return result.data
      }
      return await moodleRequest(endpoint, initial, operation, params, fetcher, signal)
    } catch (error) {
      if (!automatic || !expired.has(error.code)) throw error
      const observed = current
      const latest = await observed
      if (latest === initial && current === observed) {
        current = renew(initial)
      }
      return moodleRequest(endpoint, await token(), operation, params, fetcher, signal)
    }
  }
  function api(operation, params = {}, fresh = false) {
    const key = JSON.stringify([operation, params, fresh])
    if (!cache.has(key)) {
      const load = (scope, id) => request(operation, params, scope, id)
      const pending = fresh ? load() : cached(operation, params, load)
      cache.set(key, pending.then(async data => {
        if (env.MOODLE_DEBUG) {
          try {
            await env.MOODLE_DEBUG.put(`${new Date().toISOString()}-${operation}-${crypto.randomUUID()}.json`, JSON.stringify(data))
          } catch {
            console.warn('Could not write Moodle response to the debug bucket')
          }
        }
        return data
      }))
    }
    return cache.get(key)
  }
  return { endpoint, token, fetcher, signal, api, account, metrics, env, refresh }
}
