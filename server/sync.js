import { enqueue, reserve } from './budget.js'
import { createMoodleClient } from './moodle.js'
import { courseTools, DAY } from './courses.js'
import { exclusive } from './cache.js'
import { catalog, cleanup, indexDocument } from './library.js'

export function currentCourse(course, now) {
  return (!course.startdate || course.startdate <= now) && (!course.enddate || course.enddate > now)
}

export function statusDue(item, snapshot, now) {
  if (item.grade_only) return false
  if (!snapshot) return true
  const left = item.duedate ? item.duedate - now : Infinity
  let interval
  if (left < -7 * DAY) interval = DAY
  else if (snapshot.submitted) interval = 12 * 3600
  else if (left < 0 || left > 7 * DAY) interval = 6 * 3600
  else if (left <= 3 * 3600) interval = 900
  else if (left <= DAY) interval = 1800
  else interval = 2 * 3600
  // Compare quarter-hour buckets so queue latency doesn't skip the next tick.
  return Math.floor(now / 900) - Math.floor(snapshot.updated / 900) >= interval / 900
}

async function dueAssignments(env, account, items, now) {
  const { results } = await env.DB.prepare(`SELECT json_extract(params,'$.assignid') AS id, updated,
    CASE WHEN json_type(payload,'$.lastattempt.teamsubmission')='object'
              AND json_extract(payload,'$.lastattempt.teamsubmission') <> '{}'
      THEN json_extract(payload,'$.lastattempt.teamsubmission.status')
      ELSE json_extract(payload,'$.lastattempt.submission.status') END AS status
    FROM snapshots WHERE account=? AND operation='mod_assign_get_submission_status' AND updated>?`)
    .bind(account, now - DAY).all()
  const previous = new Map(results.map(row => [row.id, { updated: row.updated, submitted: row.status === 'submitted' }]))
  return items.filter(item => statusDue(item, previous.get(item.id), now))
}

export async function scheduled(event, env) {
  const account = await createMoodleClient(env).account()
  const tick = Math.floor(event.scheduledTime / 900000)
  const types = ['assignments']
  if (tick % 2 === 0) types.push('news', 'events')
  if (tick % 8 === 0) types.push('grades')
  if (tick % 24 === 0) types.push('courses')
  if (tick % 96 === 0) types.push('cleanup')
  await enqueue(env, types.map(type => ({ body: { account, type, tick } })))
}

async function run(moodle, job) {
  const { env } = moodle
  const { type, account, tick, course } = job
  const now = Math.floor(Date.now() / 1000)
  const tools = courseTools(moodle, now)
  switch (type) {
    case 'courses': {
      const courses = (await tools.get_my_courses()).filter(course => currentCourse(course, now))
      await enqueue(env, courses.map(({ id, enddate }) =>
        ({ body: { account, type: 'catalog', course: id, tick, enddate } })))
      break
    }
    case 'catalog':
      if (!job.enddate || job.enddate > now) await catalog(moodle, course, job.enddate)
      break
    case 'file':
      if (!job.enddate || job.enddate > now) await indexDocument(moodle, job)
      break
    case 'assignments': {
      const items = await dueAssignments(env, account, await tools.get_assignments(), now)
      const batches = []
      for (let i = 0; i < items.length; i += 12) {
        const ids = items.slice(i, i + 12).map(item => item.id)
        batches.push({ body: { account, type: 'statuses', tick, ids } })
      }
      await enqueue(env, batches)
      break
    }
    case 'statuses': {
      let failure
      for (const id of job.ids) {
        try {
          await tools.get_assignment_status(id, false)
        } catch (error) {
          failure = error
        }
      }
      if (failure) throw failure
      break
    }
    case 'events': await tools.get_upcoming_events(); break
    case 'grades': await tools.get_grades(); break
    case 'news': await tools.get_course_announcements(); break
    case 'cleanup': await cleanup(env); break
    default: throw new Error('Unknown sync job')
  }
}

export async function queue(batch, env) {
  for (const message of batch.messages) {
    const job = message.body
    const { account, type } = job
    if (message.attempts > 1) await reserve(env, 'queue', 1)
    if (type !== 'cleanup' && !await reserve(env, 'd1', 2)) {
      message.ack()
      continue
    }
    const key = type === 'file' || type === 'catalog' ? 'catalog:' + job.course : type + ':' + (job.ids?.[0] ?? '')
    const name = type === 'file' ? job.id : key
    const record = success => env.DB.prepare('INSERT OR REPLACE INTO sync_logs VALUES (?,?,?,?)')
      .bind(account, name, Date.now(), success).run()
    try {
      const moodle = createMoodleClient(env, undefined, undefined, true)
      if (account === await moodle.account()) {
        await exclusive(env, account, key, async () => {
          await run(moodle, job)
          await record(1)
        })
      }
      message.ack()
    } catch {
      await record(0).catch(() => {})
      console.warn({ job: type, attempt: message.attempts, success: false })
      message.retry({ delaySeconds: Math.min(600, 30 * 2 ** message.attempts) })
    }
  }
}
