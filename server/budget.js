// Project-level estimates, independent of other Workers using the same account.
export const limits = { browser: 480, ai: 8000, queue: 8000, kv: 800, d1: 80000 }
const today = () => Math.floor(Date.now() / 86400000)

export function changeBudget(state, { resource, amount, day }) {
  return state.blockConcurrencyWhile(async () => {
    if (!Object.hasOwn(limits, resource) || !Number.isSafeInteger(amount) ||
        (amount < 0 && resource !== 'browser') || day !== today()) return new Response(null, { status: 400 })
    const saved = await state.storage.get(resource)
    const used = saved?.day === day ? saved.used : 0
    if (used + amount > limits[resource]) return new Response(null, { status: 429 })
    await state.storage.put(resource, { day, used: Math.max(0, used + amount) })
    return new Response(null, { status: 204 })
  })
}

export async function reserve(env, resource, amount, day = today()) {
  if (!env.COORDINATOR) return true
  try {
    const result = await env.COORDINATOR.getByName('usage-v1').fetch('https://coordinator.internal/budget', {
      method: 'POST', body: JSON.stringify({ resource, amount, day }),
    })
    return result.ok
  } catch {
    return false
  }
}

export async function enqueue(env, messages) {
  for (let i = 0; i < messages.length; i += 100) {
    const batch = messages.slice(i, i + 100)
    // One write, one read and one delete for each small message.
    if (!await reserve(env, 'queue', batch.length * 3)) return
    await env.JOBS.sendBatch(batch)
  }
}

export async function cacheValue(env, key, value, expirationTtl) {
  if (env.CACHE && await reserve(env, 'kv', 1)) {
    await env.CACHE.put(key, JSON.stringify(value), { expirationTtl })
  }
}

export async function withBrowserBudget(env, run) {
  const day = today()
  const seconds = 60
  if (!await reserve(env, 'browser', seconds, day)) {
    throw new Error('Browser Run budget unavailable. Try cached pages or PDF text.')
  }
  const start = Date.now()
  try {
    return await run(seconds * 1000)
  } finally {
    const used = Math.max(1, Math.ceil((Date.now() - start) / 1000))
    if (used !== seconds) await reserve(env, 'browser', used - seconds, day)
  }
}
