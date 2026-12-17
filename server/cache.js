import { changeBudget, cacheValue, reserve } from './budget.js'
import { createHash } from 'node:crypto'

export function digest(...parts) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32)
}

const lifetime = {
  core_enrol_get_users_courses: 21600,
  core_course_get_contents: 3600,
  mod_assign_get_assignments: 900,
  mod_assign_get_submission_status: 120,
  gradereport_overview_get_course_grades: 600,
  gradereport_user_get_grade_items: 600,
  core_calendar_get_calendar_upcoming_view: 1800,
  mod_forum_get_forums_by_courses: 300,
  mod_forum_get_forum_discussions: 300,
  core_completion_get_course_completion_status: 900,
  mod_quiz_get_quizzes_by_courses: 900,
}

// Only cache allowlisted read operations. Strip credentials even from embedded file URLs.
function serialize(value) {
  return JSON.stringify(value, (name, item) => {
    if (/^(?:wstoken|token|privatetoken|password|sesskey)$/i.test(name)) return undefined
    return typeof item === 'string' ? item.replace(/([?&])(?:wstoken|token|sesskey)=[^&#\s"']*/gi, '$1') : item
  })
}

export async function optional(operation, fallback = null) {
  try {
    return await operation()
  } catch {
    return fallback
  }
}

export async function coordinate(env, account, action, key, owner) {
  if (!env.COORDINATOR) return true
  const stub = env.COORDINATOR.getByName(account)
  const response = await stub.fetch('https://coordinator.internal/' + action, {
    method: 'POST', body: JSON.stringify({ key, owner }),
  })
  return response.ok
}

export async function exclusive(env, account, key, work) {
  const owner = crypto.randomUUID()
  if (!await coordinate(env, account, 'acquire', key, owner)) throw new Error('Already processing this item. Retry shortly.')
  try {
    return await work()
  } finally {
    await optional(() => coordinate(env, account, 'release', key, owner))
  }
}

export const downloadLifetime = 300

// Each token has its own Durable Object. Serialize redemption before opening Moodle.
export function handleTicket(state, action, grant, now = Date.now) {
  return state.blockConcurrencyWhile(async () => {
    const storage = state.storage
    if (action === '/issue') {
      const until = now() + downloadLifetime * 1000
      await storage.setAlarm(until)
      await storage.put('grant', { ...grant, until })
      return new Response(null, { status: 201 })
    }
    const saved = await storage.get('grant')
    if (!saved) return new Response(null, { status: 410 })
    await storage.delete('grant')
    await storage.deleteAlarm()
    return saved.until > now() ? Response.json(saved) : new Response(null, { status: 410 })
  })
}

export class MoodleCoordinator {
  constructor(state) {
    this.state = state
    this.pending = new Map()
    this.active = 0
  }

  async alarm() {
    await this.state.storage.delete('grant')
  }

  async fetch(request) {
    const body = await request.json()
    const { grant, key, owner, operation, params, token, endpoint } = body
    const action = new URL(request.url).pathname
    if (action === '/budget') return changeBudget(this.state, body)
    if (action === '/issue' || action === '/redeem') return handleTicket(this.state, action, grant)
    if (action === '/read') {
      if (!Object.hasOwn(lifetime, operation)) return new Response(null, { status: 400 })
      if (!this.pending.has(key)) {
        if (this.active >= 6) return new Response(null, { status: 429 })
        this.active++
        const promise = import('./moodle.js').then(({ moodleRequest }) =>
          moodleRequest(endpoint, token, operation, params)).then(data => ({ data }),
          error => ({ error: error.code ?? 'network_error', message: error.message }))
          .finally(() => {
            this.pending.delete(key)
            this.active--
          })
        this.pending.set(key, promise)
      }
      return Response.json(await this.pending.get(key))
    }
    return this.state.blockConcurrencyWhile(async () => {
      const now = Date.now()
      const locks = (await this.state.storage.get('locks') ?? []).filter(lock => lock.until > now)
      const current = locks.find(lock => lock.key === key)
      if (action === '/acquire') {
        if (current || locks.length >= 8) return new Response(null, { status: 409 })
        locks.push({ owner, key, until: now + 180000 })
      } else if (action === '/release' && current?.owner === owner) {
        locks.splice(locks.indexOf(current), 1)
      } else return new Response(null, { status: 409 })
      await this.state.storage.put('locks', locks)
      return new Response(null, { status: 204 })
    })
  }
}

export function snapshots(env, identity, refresh, metrics, aggregate) {
  const db = env.DB
  let statuses
  return async function cached(operation, params, load) {
    const ttl = lifetime[operation]
    if (!ttl || (!db && !env.CACHE)) return load()
    const account = await identity()
    const args = JSON.stringify(params)
    const key = digest(account, operation, args)
    const now = Date.now()
    const submission = operation === 'mod_assign_get_submission_status'
    // Batch submission reads for dashboard tools. Frequent status writes stay in D1.
    const kv = !submission && env.CACHE
    if (!refresh) {
      const hit = await optional(async () => {
        if (kv) {
          const item = await kv.get(key, 'json')
          if (item && item.updated > now - ttl * 1000) return item
        }
        if (!db) return
        if (submission) {
          statuses ??= db.prepare('SELECT params,payload,updated FROM snapshots WHERE account=? AND operation=? AND updated>?')
            .bind(account, operation, now - (aggregate ? 21600 : ttl) * 1000).all()
            .then(({ results }) => new Map(results.map(row => [row.params, row])))
          return (await statuses).get(args)
        }
        return db.prepare('SELECT payload,updated FROM snapshots WHERE account=? AND operation=? AND params=? AND updated>?')
          .bind(account, operation, args, now - ttl * 1000).first()
      })
      if (hit) {
        metrics.hits++
        metrics.oldest = Math.min(metrics.oldest ?? now, hit.updated)
        return JSON.parse(hit.payload)
      }
    }
    const result = await load(account, key)
    const payload = serialize(result)
    if (payload.length < 450000) {
      if (db && await reserve(env, 'd1', 3)) {
        const write = () => db.prepare(`INSERT INTO snapshots VALUES (?,?,?,?,?)
          ON CONFLICT(account,operation,params) DO UPDATE SET payload=excluded.payload, updated=excluded.updated
          WHERE excluded.updated >= snapshots.updated`).bind(account, operation, args, payload, now).run()
        if (refresh) await write()
        else await optional(write)
      }
      if (kv && !refresh) await optional(() => cacheValue(env, key, { updated: now, payload }, ttl))
    }
    return result
  }
}
