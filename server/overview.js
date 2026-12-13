import { DAY, bestEffort, date, isoTime, monday, pick } from './courses.js'

const urgencyOrder = ['overdue', 'due_soon', 'upcoming', 'recently_graded', 'no_due_date']
const keywords = {
  deadlines: ['deadline', 'due', 'due date', 'overdue', 'late', 'submit', 'дедлайн', 'завдання'],
  grades: ['grade', 'score', 'mark', 'result', 'gpa', 'оцінк', 'бал'],
  courses: ['course', 'class', 'enroll', 'progress', 'курс', 'предмет'],
  assignments: ['assignment', 'homework', 'task', 'project', 'робот', 'практ'],
  announcements: ['announcement', 'news', 'notice', 'forum', 'post', 'оголошення', 'новин'],
  schedule: ['schedule', 'calendar', 'event', 'upcoming', 'timetable', 'розклад'],
  search: ['search', 'find', 'look for', 'material', 'resource', 'знайти', 'пошук'],
}

export function overviewTools(courses, now) {
  const {
    get_assignments, get_assignment_status, get_upcoming_deadlines, get_grades, get_my_courses,
    get_upcoming_events, get_course_progress, get_course_announcements, search_course_materials,
  } = courses
  const status = item => bestEffort(() => get_assignment_status(item.id, false), null)
  const formatDue = item => item.duedate > 0 ? isoTime(item.duedate) : null
  const itemFields = item => ({ ...pick(item, ['id', 'name', 'duedate']), course: item.coursename, duedate_formatted: formatDue(item) })
  const gradedCourses = () => bestEffort(async () => (await get_grades()).filter(grade => grade.grade), [])
  const recentGrades = grades => grades.map(grade => ({
    itemname: grade.course_name, grade: grade.grade, percentage: null, feedback: null,
  }))
  async function get_actionable_tasks() {
    const tasks = []
    for (const item of await get_assignments()) {
      const submission = await status(item)
      if (!submission || (submission.submitted && !submission.graded)) continue
      let urgency = 'no_due_date'
      if (submission.submitted) urgency = 'recently_graded'
      else if (item.duedate > 0 && item.duedate < now) urgency = 'overdue'
      else if (item.duedate > 0 && item.duedate - now < 3 * DAY) urgency = 'due_soon'
      else if (item.duedate > 0) urgency = 'upcoming'
      tasks.push({
        ...itemFields(item), status: submission.submitted ? 'graded' : submission.submission_status || 'not_started',
        urgency, type: 'assignment',
      })
    }
    return tasks.sort((a, b) => urgencyOrder.indexOf(a.urgency) - urgencyOrder.indexOf(b.urgency) ||
      (a.duedate || Infinity) - (b.duedate || Infinity))
  }
  async function get_overdue_assignments() {
    const overdue = []
    for (const item of await get_assignments()) {
      if (item.duedate <= 0 || item.duedate >= now) continue
      const submission = await status(item)
      if (!submission || submission.submitted) continue
      overdue.push({
        ...itemFields(item), days_overdue: Math.floor((now - item.duedate) / DAY),
        submission_status: submission.submission_status,
      })
    }
    return overdue.sort((a, b) => b.days_overdue - a.days_overdue)
  }
  async function semester_dashboard() {
    const enrolled = await bestEffort(get_my_courses, [])
    const deadlines = await bestEffort(get_upcoming_deadlines, [])
    const grades = await gradedCourses()
    const byCourse = new Map(grades.map(item => [item.courseid, item.grade]))
    return {
      courses: enrolled.map(course => ({ ...pick(course, ['id', 'fullname', 'shortname', 'progress']), grade: byCourse.get(course.id) ?? null })),
      upcoming_deadlines: deadlines, recent_grades: recentGrades(grades),
    }
  }
  async function daily_briefing() {
    const start = Math.floor(now / DAY) * DAY
    const overdue = await bestEffort(get_overdue_assignments, [])
    const deadlines = await bestEffort(() => get_upcoming_deadlines(now, start + DAY), [])
    const grades = await gradedCourses()
    const events = await bestEffort(get_upcoming_events, [])
    const tasks = await bestEffort(get_actionable_tasks, [])
    const frequencies = new Map()
    for (const task of tasks) frequencies.set(task.urgency, (frequencies.get(task.urgency) ?? 0) + 1)
    return {
      date: date(now), overdue_count: overdue.length, today_deadlines: deadlines, recent_grades: recentGrades(grades),
      upcoming_events: events, actionable_tasks_summary: [...frequencies].map(([urgency, count]) => ({ urgency, count })),
    }
  }
  async function weekly_review() {
    const start = monday(now)
    let submitted_count = 0
    for (const item of await bestEffort(get_assignments, [])) {
      if (item.duedate >= start && item.duedate < start + 7 * DAY && (await status(item))?.submitted) submitted_count++
    }
    const grades = await gradedCourses()
    const deadlines = await bestEffort(() => get_upcoming_deadlines(now, start + 14 * DAY), [])
    const overdue = await bestEffort(get_overdue_assignments, [])
    return {
      week_start: date(start), week_end: date(start + 7 * DAY), submitted_count, graded_count: grades.length,
      upcoming_deadlines: deadlines, overdue_count: overdue.length, progress_summary: await bestEffort(get_course_progress, []),
    }
  }
  async function get_study_load() {
    const relevant = (await get_assignments()).filter(item => item.duedate > 0)
    const grouped = new Map()
    for (const item of relevant) {
      const key = monday(item.duedate)
      if (!grouped.has(key)) grouped.set(key, [])
      grouped.get(key).push(item)
    }
    const weeks = [...grouped].sort(([a], [b]) => a - b).map(([start, items]) => ({
      week_start: date(start), week_end: date(start + 6 * DAY), assignment_count: items.length,
      courses: [...new Set(items.map(item => item.coursename))].sort(),
      load_level: items.length <= 2 ? 'light' : items.length <= 4 ? 'medium' : 'heavy',
    }))
    const heaviest = weeks.reduce((heaviest, week) => !heaviest || week.assignment_count > heaviest.assignment_count ? week : heaviest, null)
    return {
      weeks, total_assignments: relevant.length, heaviest_week: heaviest?.week_start ?? null,
      average_per_week: weeks.length ? Math.round(relevant.length / weeks.length * 10) / 10 : 0,
    }
  }
  async function ask_moodle(question) {
    const lower = question.toLowerCase()
    let sources = Object.keys(keywords).filter(source => keywords[source].some(keyword => lower.includes(keyword)))
    if (!sources.length) sources = ['deadlines', 'courses']
    const query = lower.replace(/search|find|look for|знайти|пошук/g, '').trim()
    const options = {
      deadlines: [get_upcoming_deadlines, 'upcoming_deadlines', 'deadline', 5,
        count => count ? `You have ${count} upcoming deadline(s).` : 'You have no upcoming deadlines.'],
      grades: [async () => (await get_grades()).filter(item => item.grade), 'grades_overview', 'grade', Infinity,
        count => count ? `Grades available for ${count} course(s).` : ''],
      courses: [async () => (await get_my_courses()).map(item => ({ id: item.id, name: item.fullname, progress: item.progress })),
        'my_courses', 'course', Infinity, count => `You are enrolled in ${count} course(s).`],
      assignments: [async () => (await get_actionable_tasks()).filter(item => ['overdue', 'due_soon'].includes(item.urgency)),
        'actionable_tasks', 'task', 5, count => count ? `You have ${count} urgent task(s).` : ''],
      announcements: [get_course_announcements, 'course_announcements', 'announcement', 5,
        count => count ? `There are ${count} recent announcement(s).` : ''],
      schedule: [get_upcoming_events, 'upcoming_events', 'event', 5, count => count ? `You have ${count} upcoming event(s).` : ''],
      search: [() => search_course_materials(query), 'search', 'search_result', 5,
        count => count ? `Found ${count} result(s) for '${query}'.` : `No results found for '${query}'.`],
    }
    const data_sources = []
    const relevant_items = []
    const parts = []
    for (const source of sources) {
      if (source === 'search' && !query) continue
      const [operation, name, type, limit, summary] = options[source]
      try {
        const items = await operation()
        data_sources.push(name)
        relevant_items.push(...items.slice(0, limit).map(data => ({ type, data })))
        parts.push(summary(items.length))
      } catch (error) {
        parts.push(`Could not fetch ${source}: ${error.message}`)
      }
    }
    return { question, answer: parts.filter(Boolean).join(' ') || 'No relevant information found.', data_sources, relevant_items }
  }
  return { get_actionable_tasks, get_overdue_assignments, semester_dashboard, daily_briefing, weekly_review, get_study_load, ask_moodle }
}
