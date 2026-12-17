import assert from 'node:assert/strict'
import test from 'node:test'
import { statusDue, currentCourse } from '../server/sync.js'
import { browserPdf } from '../server/browser.js'
import { MoodleCoordinator } from '../server/cache.js'
import { cacheValue, enqueue, limits, reserve, withBrowserBudget } from '../server/budget.js'

test('status polling follows deadlines and submission state', () => {
  const hour = 3600, now = 3600000
  for (const [hours, submitted, interval] of [
    [2, false, 0.25], [18, false, 0.5], [36, false, 2], [200, false, 6],
    [1, true, 12], [-200, false, 24], [-2, false, 6],
  ]) {
    const item = { duedate: now + hours * hour }
    const updated = now - interval * hour
    assert.equal(statusDue(item, { updated, submitted }, now), true)
    assert.equal(statusDue(item, { updated: updated + 900, submitted }, now), false)
  }
  assert.equal(statusDue({ grade_only: true }, null, now), false)
  assert.equal(statusDue({}, null, now), true)
  assert.equal(statusDue({}, { updated: now - hour }, now), false)
})

test('course dates bound automatic indexing while missing dates stay eligible', () => {
  assert.equal(currentCourse({ startdate: 11 }, 10), false)
  assert.equal(currentCourse({ enddate: 10 }, 10), false)
  assert.equal(currentCourse({ startdate: 10, enddate: 11 }, 10), true)
  assert.equal(currentCourse({}, 10), true)
})

test('render cache isolates accounts, file versions and selections and skips failed renders', async () => {
  const store = new Map()
  const DOCUMENTS = {
    get: async key => store.get(key),
    put: async (key, value, meta) => store.set(key, { ...meta, json: () => JSON.parse(value) }),
  }
  let calls = 0, account = 'A'
  const moodle = { env: { DOCUMENTS, BROWSER: {}, pdfSource: () => {} }, account: () => account, metrics: { hits: 0 } }
  const file = { metadata: { filename: 'x.pdf', timemodified: 1 } }
  const render = async () => ({ details: 'ok', images: [{ data: String(++calls) }] })
  const read = (options = { inspect: true }) => browserPdf(moodle, 1, file, options, render)
  assert.deepEqual(await read(), await read())
  await read({ pages: '2', asImages: true })
  await read()
  assert.equal(calls, 2)
  account = 'B'
  await read()
  file.metadata.timemodified++
  await read()
  assert.equal(calls, 4)
  await browserPdf(moodle, 1, file, { pages: '4' }, async () => ({ details: 'Image rendering unavailable.' }))
  await read({ pages: '4' })
  assert.equal(calls, 5)
})

test('daily budget blocks excess work, refunds browser time and resets stale counters', async () => {
  const storage = new Map()
  storage.put = storage.set
  const coordinator = new MoodleCoordinator({ storage, blockConcurrencyWhile: work => work() })
  const env = { COORDINATOR: { getByName: () => ({ fetch: (url, init) => coordinator.fetch(new Request(url, init)) }) },
    JOBS: { sendBatch: () => assert.fail() }, CACHE: { put: () => assert.fail() } }
  await withBrowserBudget(env, async () => {})
  assert.equal(storage.get('browser').used, 1)
  for (const resource of Object.keys(limits)) {
    assert.equal(await reserve(env, resource, limits[resource] - (storage.get(resource)?.used ?? 0)), true)
    assert.equal(await reserve(env, resource, 1), false)
  }
  await assert.rejects(withBrowserBudget(env, () => assert.fail()), /budget/)
  await enqueue(env, [{ body: {} }])
  await cacheValue(env, 'key', {}, 900)
  storage.set('ai', { day: 0, used: limits.ai })
  assert.equal(await reserve(env, 'ai', 1), true)
})
