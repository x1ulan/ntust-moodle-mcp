import { searchIndex } from './library.js'
import { calendar } from './time.js'
import { activityTools, enrich, plain, publicUrl } from './activities.js'
import { arrayParams } from './moodle.js'

export function normalize(text) {
  return text.toLowerCase().replace(/第\s*([零一二三四五六七八九十\d]{1,3})\s*章/g, (_, digits) => {
    const [tens, ones] = digits.split('十')
    const number = value => Number(value.replace(/[零一二三四五六七八九]/g, d => '零一二三四五六七八九'.indexOf(d)))
    const chapter = ones === undefined ? number(tens) : (number(tens) || 1) * 10 + number(ones)
    return ' chapter ' + chapter + ' '
  }).replace(/(?<![a-z])ch(?:apter|ap)?[\s_.-]*(\d{1,2})(?!\d)/g, ' chapter $1 ').trim()
}

const updateNames = {
  "configuration": "settings changed",
  "fileupdated": "file updated",
  "contentfiles": "files changed",
  "grades": "grades changed",
  "introfiles": "description files changed",
  "gradeitems": "grades changed",
  "outcomes": "outcomes changed",
  "comments": "new comments",
  "ratings": "new ratings",
  "completion": "completion changed",
  "submissions": "submission changed",
  "usersubmissions": "submissions changed",
  "discussions": "new or changed discussions",
  "posts": "new posts",
  "entries": "new entries",
  "attempts": "attempts changed",
  "questions": "questions changed",
  "answers": "answers changed"
}

export const DAY = 86400
export const pick = (value, keys) => Object.fromEntries(keys.map(key => [key, value[key]]))
export async function bestEffort(operation, fallback) {
  try {
    return await operation()
  } catch {
    return fallback
  }
}

const privateContentFields = [
  'filepath', 'timecreated', 'timemodified', 'sortorder', 'isexternalfile',
  'repositorytype', 'userid', 'author', 'license', 'mimetype',
]
export function courseTools(moodle, now, time = calendar()) {
  const { api } = moodle
  const { isoTime } = time
  async function userId() {
    return (await api('core_webservice_get_site_info')).userid
  }
  async function get_my_courses() {
    const courses = await api('core_enrol_get_users_courses', { userid: await userId() })
    return courses.map(course => ({
      id: course.id, fullname: plain(course.fullname) ?? '', shortname: plain(course.shortname) ?? '',
      category: course.category ?? 0, progress: course.progress ?? null, format: course.format ?? '',
      startdate: course.startdate ?? 0, enddate: course.enddate ?? 0,
    }))
  }
  function rawCourse(courseid) {
    return api('core_course_get_contents', { courseid })
  }
  async function get_course_content(courseid) {
    const sections = (await rawCourse(courseid)).map(section => ({
      ...pick(section, ['name', 'section', 'summary']),
      visible: section.visible ?? 1,
      uservisible: section.uservisible ?? true,
      modules: (section.modules ?? []).map(module => ({
        ...pick(module, ['id', 'name', 'modname', 'dates', 'description', 'availabilityinfo']),
        url: publicUrl(module.url) ?? null,
        contents: module.contents?.map(item => {
          const content = { ...item }
          for (const key of privateContentFields) delete content[key]
          if (content.fileurl) content.fileurl = publicUrl(content.fileurl)
          return content
        }) ?? null,
      })),
    }))
    return enrich(api, courseid, sections)
  }
  async function get_upcoming_events() {
    const data = await api('core_calendar_get_calendar_upcoming_view')
    return (data.events ?? []).map(event => ({
      ...pick(event, ['id', 'name', 'formattedtime', 'description', 'popupname']),
      url: publicUrl(event.url),
    }))
  }
  async function get_assignments(courseids) {
    const data = await api('mod_assign_get_assignments', arrayParams('courseids', courseids ?? []))
    return (data.courses ?? []).flatMap(course => (course.assignments ?? []).map(assignment => ({
      id: assignment.id ?? 0, name: plain(assignment.name) ?? '', cmid: assignment.cmid ?? 0, duedate: assignment.duedate ?? 0,
      cutoffdate: assignment.cutoffdate ?? 0, intro: plain(assignment.intro),
      courseid: course.id ?? 0, coursename: plain(course.fullname) ?? '',
      grade_only: Boolean(assignment.nosubmissions), attachments: (assignment.introattachments ?? []).map(f => f.filename),
    })))
  }
  async function get_assignment_status(assignid, withDates = true) {
    const data = await api('mod_assign_get_submission_status', { assignid })
    const attempt = data.lastattempt ?? {}
    const team = attempt.teamsubmission
    const submission = team && Object.keys(team).length ? team : attempt.submission
    const submission_status = submission?.status ?? null
    const assignment = withDates ? (await get_assignments()).find(item => item.id === assignid) : undefined
    return {
      submission_status, grading_status: attempt.gradingstatus ?? null,
      duedate: assignment?.duedate ?? 0, cutoffdate: assignment?.cutoffdate ?? 0,
      extensionduedate: attempt.extensionduedate ?? 0, late: Boolean(attempt.late),
      submitted: submission_status === 'submitted', graded: Boolean(attempt.graded || data.feedback?.gradefordisplay),
      submitted_at: submission_status === 'submitted' ? submission.timemodified ?? 0 : 0,
      grade: plain(data.feedback?.gradefordisplay), graded_at: data.feedback?.grade?.timemodified ?? 0,
    }
  }
  async function get_upcoming_deadlines(start = now, end = Infinity) {
    const deadlines = []
    for (const item of await get_assignments()) {
      if (item.grade_only || item.duedate <= start || item.duedate >= end || item.duedate <= 0) continue
      const status = await bestEffort(() => get_assignment_status(item.id, false), null)
      deadlines.push({
        assignment_id: item.id, assignment_name: item.name, course_name: item.coursename,
        duedate: item.duedate, duedate_formatted: isoTime(item.duedate),
        submitted: status?.submitted ?? false, submission_status: status?.submission_status ?? null,
      })
    }
    return deadlines.sort((a, b) => a.duedate - b.duedate)
  }
  async function get_grades(courseid) {
    const userid = await userId()
    if (courseid) {
      let data
      try {
        data = await api('gradereport_user_get_grade_items', { courseid, userid })
      } catch (error) {
        if (!['network_error', 'http_error', 'invalid_response'].includes(error.code)) throw error
        const report = await api('gradereport_user_get_grades_table', { courseid, userid })
        return (report.tables?.[0]?.tabledata ?? []).filter(row => row?.grade).map(row => ({
          itemname: plain(row.itemname?.content) || '(unnamed)', grade: plain(row.grade.content),
          itemtype: row.itemname?.content?.includes('/mod/') ? 'mod' : null,
          percentage: plain(row.percentage?.content), feedback: plain(row.feedback?.content),
          range: plain(row.range?.content), weight: plain(row.weight?.content),
        }))
      }
      const text = value => value == null ? null : plain(String(value))
      return (data.usergrades?.[0]?.gradeitems ?? []).map(item => ({
        itemname: text(item.itemname?.value ?? item.itemname) ||
          ({ course: 'Course total', category: 'Category total' }[item.itemtype] ?? '(unnamed)'),
        itemtype: item.itemtype ?? null, grade: text(item.gradeformatted || (item.graderaw ?? item.grade)),
        percentage: text(item.percentageformatted || item.percentage), feedback: text(item.feedback),
        range: text(item.rangeformatted ?? item.range), weight: text(item.weightformatted ?? item.weight),
      }))
    }
    const data = await api('gradereport_overview_get_course_grades', { userid })
    const names = new Map((await get_my_courses()).map(course => [course.id, course.fullname]))
    return (data.grades ?? []).map(grade => ({
      courseid: grade.courseid ?? 0, course_name: names.get(grade.courseid) ?? 'Unknown',
      grade: String(grade.grade ?? ''), rank: grade.rank ?? null,
    }))
  }
  async function search_course_materials(query) {
    const needle = normalize(query)
    if (!needle) return []
    const courses = await get_my_courses()
    const results = moodle.env?.DB ? await bestEffort(() => searchIndex(moodle, query, courses), []) : []
    for (const course of courses) {
      const content = moodle.env?.DB ? rawCourse : get_course_content
      for (const section of await bestEffort(() => content(course.id), [])) {
        for (const module of section.modules ?? []) {
          if (module.uservisible === false || section.uservisible === false) continue
          const words = [module.name, module.description, section.name, section.summary, ...(module.contents ?? []).map(file => file?.filename)]
          const text = normalize(words.join(' '))
          const terms = needle.match(/chapter \d+|[^\s]+/g)
          if (terms.every(term => term.startsWith('chapter ') ? text.split(/(?=chapter )/).some(part =>
            part.match(/^chapter \d+/)?.[0] === term) : text.includes(term))) {
            results.push({ title: module.name || '', url: publicUrl(module.url) || '', content: section.name || '', course_name: course.fullname })
          }
        }
      }
    }
    return results
  }
  async function get_recent_activity(since = null) {
    since ??= now - 7 * DAY
    const activities = []
    const courses = await get_my_courses()
    const errors = []
    for (const course of courses) {
      const data = await api('core_course_get_updates_since', { courseid: course.id, since }).catch(error => {
        errors.push(error)
        return {}
      })
      if (!data.instances?.length) continue
      const sections = await bestEffort(() => rawCourse(course.id), [])
      const modules = new Map(sections.flatMap(section => (section.modules ?? []).map(m => [m.id, m])))
      for (const item of data.instances) {
        const updates = [...(item.updates ?? [])].sort((a, b) => (b.timeupdated ?? 0) - (a.timeupdated ?? 0))
        if (!updates.length && !item.timecreated) continue
        const timestamp = updates[0]?.timeupdated || item.timecreated || 0
        const module = modules.get(item.id)
        const type = module?.modname || item.contextlevel || item.component || 'update'
        const name = module ? module.name + ' (' + type + ')' : item.name || type
        const changes = [...new Set(updates.map(u => updateNames[u.name] || u.name || 'changed'))]
        activities.push({
          course: course.fullname, type, description: name + ': ' + (changes.join(', ') || 'changed') +
            (timestamp ? '' : ' (time not given by Moodle)'),
          timestamp, timestamp_formatted: timestamp ? isoTime(timestamp) : null, url: publicUrl(module?.url) ?? null,
        })
      }
    }
    if (errors.length && errors.length === courses.length) throw errors[0]
    return activities.sort((a, b) => b.timestamp - a.timestamp)
  }
  async function get_course_announcements(courseid) {
    const courses = await get_my_courses()
    const names = new Map(courses.map(course => [course.id, course.fullname]))
    const ids = courseid ? [courseid] : [...names.keys()]
    if (!ids.length) return []
    const data = await bestEffort(() => api('mod_forum_get_forums_by_courses', arrayParams('courseids', ids)), [])
    const announcements = []
    for (const forum of Array.isArray(data) ? data : data.forums ?? []) {
      if (forum.type !== 'news') continue
      const data = await bestEffort(() => api('mod_forum_get_forum_discussions', { forumid: forum.id, page: 0, perpage: 20 }), [])
      for (const discussion of Array.isArray(data) ? data : data.discussions ?? []) {
        const created = discussion.created || discussion.timemodified || 0
        announcements.push({
          id: discussion.id ?? 0, subject: discussion.subject ?? '', message: plain(discussion.message) ?? '',
          course: names.get(forum.course) ?? '', author: discussion.userfullname ?? '',
          date: created, date_formatted: created > 0 ? isoTime(created) : '',
        })
      }
    }
    return announcements.sort((a, b) => b.date - a.date)
  }
  async function get_course_progress(courseid) {
    const userid = await userId()
    const results = []
    for (const course of await get_my_courses()) {
      if (courseid && course.id !== courseid) continue
      const data = await bestEffort(() => api('core_completion_get_course_completion_status', { courseid: course.id, userid }), null)
      let statuses = data?.status ?? data?.completionstatus?.completions ?? []
      if (!statuses.length) {
        const sections = await bestEffort(() => rawCourse(course.id), [])
        statuses = sections.flatMap(s => s.modules ?? []).filter(m => m.uservisible !== false && (m.completion ?? m.completiondata?.hascompletion) &&
            m.completiondata && m.completiondata.istrackeduser !== false)
          .map(m => ({ complete: [1, 2].includes(m.completiondata.state) }))
      }
      if (!statuses.length) {
        for (const item of await bestEffort(() => get_assignments([course.id]), [])) {
          if (item.grade_only) continue
          const status = await bestEffort(() => get_assignment_status(item.id, false), null)
          statuses.push({ complete: status?.submitted })
        }
      }
      const completed = statuses.filter(item => item.complete).length
      results.push({
        courseid: course.id, coursename: course.fullname,
        progress_percentage: statuses.length ? Math.round(completed / statuses.length * 1000) / 10 : course.progress,
        completed_activities: completed, total_activities: statuses.length,
      })
    }
    return results
  }
  async function get_course_health(courseid) {
    const course = (await get_my_courses()).find(item => item.id === courseid)
    const grades = await bestEffort(() => get_grades(), [])
    const assignments = (await get_assignments([courseid])).filter(item => !item.grade_only)
    let unsubmitted_count = 0
    let overdue_count = 0
    for (const item of assignments) {
      const status = await bestEffort(() => get_assignment_status(item.id, false), null)
      if (status && !status.submitted) {
        unsubmitted_count++
        if (item.duedate > 0 && item.duedate < now) overdue_count++
      }
    }
    let lastActivity = 0
    for (const section of await bestEffort(() => rawCourse(courseid), [])) {
      for (const module of section.modules ?? []) {
        for (const file of module.contents ?? []) lastActivity = Math.max(lastActivity, file.timemodified || file.timecreated || 0)
      }
    }
    return {
      courseid, coursename: course?.fullname ?? '', progress: course?.progress ?? (await get_course_progress(courseid))[0]?.progress_percentage ?? null,
      grade: grades.find(item => item.courseid === courseid)?.grade ?? null,
      unsubmitted_count, overdue_count, total_assignments: assignments.length,
      last_activity: lastActivity ? isoTime(lastActivity) : null,
    }
  }
  return {
    time, ...activityTools(api, rawCourse), rawCourse, get_my_courses, get_course_content, get_upcoming_events, get_assignments,
    get_assignment_status, get_upcoming_deadlines, get_grades, search_course_materials,
    get_recent_activity, get_course_announcements, get_course_progress, get_course_health,
  }
}
