import { arrayParams } from './moodle.js'

export const DAY = 86400
export const isoTime = seconds => new Date(seconds * 1000).toISOString().replace('.000Z', '+00:00')
export const date = seconds => isoTime(seconds).slice(0, 10)
export const monday = seconds => {
  const start = Math.floor(seconds / DAY) * DAY
  return start - ((new Date(start * 1000).getUTCDay() + 6) % 7) * DAY
}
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
function publicUrl(value) {
  if (!value) return value
  return value.replace(/([?&])(?:wstoken|token)=[^&#]*(&?)/gi, (_, delimiter, next) => next ? delimiter : '')
}

export function courseTools({ api }, now) {
  async function userId() {
    return (await api('core_webservice_get_site_info')).userid
  }
  async function get_my_courses() {
    const courses = await api('core_enrol_get_users_courses', { userid: await userId() })
    return courses.map(course => ({
      ...pick(course, ['id', 'fullname', 'shortname']),
      category: course.category ?? 0, progress: course.progress ?? null, format: course.format ?? '',
      startdate: course.startdate ?? 0, enddate: course.enddate ?? 0,
    }))
  }
  function rawCourse(courseid) {
    return api('core_course_get_contents', { courseid })
  }
  async function get_course_content(courseid) {
    return (await rawCourse(courseid)).map(section => ({
      ...pick(section, ['name', 'section']),
      visible: section.visible ?? 1,
      uservisible: section.uservisible ?? true,
      modules: (section.modules ?? []).map(module => ({
        ...pick(module, ['id', 'name', 'modname']),
        url: publicUrl(module.url) ?? null,
        contents: module.contents?.map(item => {
          const content = { ...item }
          for (const key of privateContentFields) delete content[key]
          if (content.fileurl) content.fileurl = publicUrl(content.fileurl)
          return content
        }) ?? null,
      })),
    }))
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
      id: assignment.id ?? 0, name: assignment.name ?? '', duedate: assignment.duedate ?? 0,
      cutoffdate: assignment.cutoffdate ?? 0, intro: assignment.intro ?? null,
      courseid: course.id ?? 0, coursename: course.fullname ?? '',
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
      submitted: submission_status === 'submitted', graded: Boolean(attempt.graded),
    }
  }
  async function get_upcoming_deadlines(start = now, end = Infinity) {
    const deadlines = []
    for (const item of await get_assignments()) {
      if (item.duedate <= start || item.duedate >= end || item.duedate <= 0) continue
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
      const data = await api('gradereport_user_get_grade_items', { courseid, userid })
      return (data.usergrades?.[0]?.gradeitems ?? []).map(item => ({
        itemname: typeof item.itemname === 'object' ? item.itemname?.value ?? '' : item.itemname ?? '',
        grade: item.gradeformatted || item.grade || null,
        percentage: item.percentageformatted || item.percentage || null,
        feedback: item.feedback ?? null,
      }))
    }
    const data = await api('gradereport_overview_get_course_grades', { userid })
    const names = new Map((await get_my_courses()).map(course => [course.id, course.fullname]))
    return (data.grades ?? []).map(grade => ({
      courseid: grade.courseid ?? 0, course_name: names.get(grade.courseid) ?? 'Unknown',
      grade: grade.grade ?? '', rank: grade.rank ?? null,
    }))
  }
  async function search_course_materials(query) {
    const needle = query.trim().toLowerCase()
    if (!needle) return []
    const results = []
    for (const course of await get_my_courses()) {
      for (const section of await bestEffort(() => get_course_content(course.id), [])) {
        for (const module of section.modules) {
          const words = [module.name, section.name, ...(module.contents ?? []).map(file => file?.filename)]
          if (words.join(' ').toLowerCase().includes(needle)) {
            results.push({ title: module.name || '', url: module.url || '', content: section.name || '', course_name: course.fullname })
          }
        }
      }
    }
    return results
  }
  async function get_recent_activity(since = null) {
    since ??= now - 7 * DAY
    const activities = []
    for (const course of await get_my_courses()) {
      const data = await bestEffort(() => api('core_course_get_updates_since', { courseid: course.id, since }), {})
      for (const item of data.instances ?? []) {
        const timestamp = item.timecreated ?? since
        activities.push({
          course: course.fullname, type: 'update', description: `Update in ${item.component ?? 'unknown'}: ${item.name ?? ''}`,
          timestamp, timestamp_formatted: isoTime(timestamp), url: null,
        })
      }
    }
    if (!activities.length) {
      for (const grade of (await bestEffort(() => get_grades(), [])).filter(item => item.grade)) {
        activities.push({
          course: grade.course_name, type: 'grade', description: `Grade received: ${grade.grade}`,
          timestamp: since, timestamp_formatted: isoTime(since), url: null,
        })
      }
    }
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
          id: discussion.id ?? 0, subject: discussion.subject ?? '', message: (discussion.message ?? '').replace(/<[^>]+>/g, '').trim(),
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
      if (!data) {
        statuses = []
        for (const item of await bestEffort(() => get_assignments([course.id]), [])) {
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
    const grades = await bestEffort(() => get_grades(courseid), [])
    const assignments = await get_assignments([courseid])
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
      courseid, coursename: course?.fullname ?? '', progress: course?.progress ?? null,
      grade: grades.find(item => item.grade && item.itemname?.toLowerCase().includes('course'))?.grade ?? null,
      unsubmitted_count, overdue_count, total_assignments: assignments.length,
      last_activity: lastActivity ? isoTime(lastActivity) : null,
    }
  }
  return {
    rawCourse, get_my_courses, get_course_content, get_upcoming_events, get_assignments,
    get_assignment_status, get_upcoming_deadlines, get_grades, search_course_materials,
    get_recent_activity, get_course_announcements, get_course_progress, get_course_health,
  }
}
