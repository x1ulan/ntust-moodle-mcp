import { labelsFor } from './classify.js'
import { plain } from './activities.js'
import { DAY, bestEffort, normalize, pick } from './courses.js'

const urgencyOrder = ['overdue', 'due_soon', 'upcoming', 'recently_graded', 'no_due_date']
const keywords = {
  deadlines: ["deadline", "due", "overdue", "late", "submit", "截止", "期限", "到期", "繳交", "交作業", "什麼時候交", "遲交", "逾期", "дедлайн"],
  grades: ["grade", "score", "mark", "result", "gpa", "成績", "分數", "幾分", "總分", "排名", "оцінк", "бал"],
  courses: ["course", "class", "enrol", "progress", "課程", "哪些課", "修了", "進度", "курс", "предмет"],
  assignments: ["assignment", "homework", "task", "project", "作業", "報告", "實驗", "專題", "待辦", "要做", "завдання", "робот", "практ"],
  announcements: ["announcement", "news", "notice", "forum", "公告", "通知", "消息", "討論區", "оголошення"],
  schedule: ["schedule", "calendar", "event", "upcoming", "timetable", "today", "tomorrow", "this week", "next week", "行事曆", "行程", "活動", "今天", "明天", "本週", "這週", "這周", "下週", "下周", "розклад"],
  exams: ["exam", "quiz", "midterm", "final", "test", "考試", "考", "期中", "期末", "小考", "測驗"],
  search: ["search", "find", "look for", "material", "slides", "resource", "找", "搜尋", "講義", "投影片", "教材", "檔案", "資料", "знайти", "пошук"],
}

export function overviewTools(courses, now, moodle) {
  const { date, isoTime, monday, day } = courses.time
  const {
    get_assignments, get_assignment_status, get_upcoming_deadlines, get_grades, get_my_courses,
    get_upcoming_events, get_course_progress, get_course_announcements, search_course_materials,
  } = courses
  const status = item => bestEffort(() => get_assignment_status(item.id, false), null)
  const formatDue = item => item.duedate > 0 ? isoTime(item.duedate) : null
  const itemFields = item => ({ ...pick(item, ['id', 'name', 'duedate']), course: item.coursename, duedate_formatted: formatDue(item) })
  const gradedCourses = () => bestEffort(async () => (await get_grades()).filter(grade => grade.grade), [])
  async function recentGrades(days) {
    const results = []
    for (const item of await get_assignments()) {
      if (item.grade_only) continue
      const submission = await status(item)
      if (!submission?.graded || submission.graded_at < now - days * DAY) continue
      results.push({
        assignment_id: item.id, name: item.name, course: item.coursename, grade: submission.grade,
        graded_at: submission.graded_at, graded_at_formatted: isoTime(submission.graded_at),
      })
    }
    return results.sort((a, b) => b.graded_at - a.graded_at)
  }
  async function get_actionable_tasks() {
    const tasks = []
    for (const item of await get_assignments()) {
      if (item.grade_only) continue
      const submission = await status(item)
      if (!submission || (submission.submitted && (!submission.graded || submission.graded_at < now - 14 * DAY))) continue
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
      if (item.grade_only) continue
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
    const enrolled = await get_my_courses()
    const deadlines = await bestEffort(get_upcoming_deadlines, [])
    const grades = await gradedCourses()
    const byCourse = new Map(grades.map(item => [item.courseid, item.grade]))
    return {
      courses: enrolled.map(course => ({ ...pick(course, ['id', 'fullname', 'shortname', 'progress']), grade: byCourse.get(course.id) ?? null })),
      upcoming_deadlines: deadlines, recent_grades: await recentGrades(14),
    }
  }
  async function daily_briefing() {
    const start = day(now)
    const overdue = await bestEffort(get_overdue_assignments, [])
    const deadlines = await bestEffort(() => get_upcoming_deadlines(now, day(start, 1)), [])
    const events = await bestEffort(get_upcoming_events, [])
    const tasks = await bestEffort(get_actionable_tasks, [])
    const frequencies = new Map()
    for (const task of tasks) frequencies.set(task.urgency, (frequencies.get(task.urgency) ?? 0) + 1)
    return {
      date: date(now), overdue_count: overdue.length, today_deadlines: deadlines, recent_grades: await recentGrades(7),
      upcoming_events: events, actionable_tasks_summary: [...frequencies].map(([urgency, count]) => ({ urgency, count })),
    }
  }
  async function weekly_review() {
    const start = monday(now)
    let submitted_count = 0
    let graded_count = 0
    for (const item of await get_assignments()) {
      if (item.grade_only) continue
      const result = await status(item)
      if (result?.submitted_at >= start && result.submitted_at <= now) submitted_count++
      if (result?.graded_at >= start && result.graded_at <= now) graded_count++
    }
    const deadlines = await bestEffort(() => get_upcoming_deadlines(now, day(start, 14)), [])
    const overdue = await bestEffort(get_overdue_assignments, [])
    return {
      week_start: date(start), week_end: date(day(start, 7)), submitted_count, graded_count,
      upcoming_deadlines: deadlines, overdue_count: overdue.length, progress_summary: await bestEffort(get_course_progress, []),
    }
  }
  async function get_study_load() {
    const relevant = (await get_assignments()).filter(item => !item.grade_only && item.duedate >= monday(now))
    const grouped = new Map()
    for (const item of relevant) {
      const key = monday(item.duedate)
      if (!grouped.has(key)) grouped.set(key, [])
      grouped.get(key).push(item)
    }
    const weeks = [...grouped].sort(([a], [b]) => a - b).map(([start, items]) => ({
      week_start: date(start), week_end: date(day(start, 6)), assignment_count: items.length,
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
    const all = await get_my_courses()
    const aliases = course => {
      const name = course.fullname.replace(/【[^】]*】|\[[^\]]*\]|[A-Z]{2,}\d[\dA-Z]+|\([^)]*\)/g, ' ')
      const english = (name.match(/[a-z&]{2,}/gi) ?? []).join(' ').toLowerCase()
      return [...(name.match(/[一-鿿]{2,}/g) ?? []), ...(english.length >= 4 ? [english] : [])]
    }
    const named = all.filter(course => aliases(course).some(name => lower.includes(name)))
    const selected = named.length ? named : all
    const names = new Map(selected.map(course => [course.id, course.fullname]))
    const matches = name => !named.length || named.some(course => course.fullname === name)
    let sources = Object.keys(keywords).filter(source => keywords[source].some(keyword => lower.includes(keyword)))
    if (!sources.length) {
      sources = await labelsFor(moodle, [question], Object.keys(keywords), 'Choose the Moodle data source for this student question.')
    }
    if (!sources.length) sources = named.length ? ['deadlines', 'assignments', 'exams', 'announcements'] : ['deadlines', 'courses']
    let window
    if (/今天|today/.test(lower)) window = [day(now), day(now, 1)]
    else if (/明天|tomorrow/.test(lower)) window = [day(now, 1), day(now, 2)]
    else if (/下週|下周|next week/.test(lower)) window = [day(monday(now), 7), day(monday(now), 14)]
    else if (/本週|這週|這周|this week/.test(lower)) window = [monday(now), day(monday(now), 7)]
    const inWindow = time => !window || (time >= window[0] && time < window[1])
    const query = normalize(lower).match(/chapter \d+/)?.[0] ?? lower.replace(/search|find|look for|знайти|пошук|幫我|搜尋|找/g, '').trim()
    async function exams() {
      const quizzes = await courses.quizzes([...names.keys()])
      const items = quizzes.map(item => ({
        name: plain(item.name), course: names.get(item.course), description: plain(item.intro),
        opens: item.timeopen ? isoTime(item.timeopen) : null, closes: item.timeclose ? isoTime(item.timeclose) : null,
        time_limit_minutes: Math.floor(item.timelimit / 60) || null, courseid: item.course, moduleid: item.coursemodule,
      }))
      const words = lower.match(/期中|期末|小考|midterm|final|quiz/g) ?? []
      const filtered = items.filter(item => words.some(word => (item.name + ' ' + item.description).toLowerCase().includes(word)))
      return filtered.length ? filtered : items
    }
    const options = {
      deadlines: [async () => (await get_upcoming_deadlines()).filter(d => matches(d.course_name) && inWindow(d.duedate)), 'deadline', 10],
      grades: [async () => (await get_grades()).filter(g => g.grade && names.has(g.courseid)), 'grade', Infinity],
      courses: [async () => selected.map(c => ({ id: c.id, name: c.fullname, progress: c.progress })), 'course', Infinity],
      assignments: [async () => (await get_actionable_tasks()).filter(t =>
        t.urgency !== 'recently_graded' && matches(t.course) && inWindow(t.duedate)), 'task', 10],
      announcements: [async () => (await get_course_announcements()).filter(a => matches(a.course)), 'announcement', 5],
      schedule: [async () => {
        const events = await get_upcoming_events()
        const filtered = events.filter(event => named.some(c => aliases(c).some(name =>
          (event.popupname + event.name).toLowerCase().includes(name))))
        return filtered.length ? filtered : events
      }, 'event', 10],
      exams: [exams, 'exam', 10],
      search: [async () => (await search_course_materials(query)).filter(r => matches(r.course_name)), 'search_result', 10],
    }
    const data_sources = []
    const relevant_items = []
    const parts = []
    for (const source of sources) {
      if (source === 'search' && !query) continue
      const [operation, type, limit] = options[source]
      try {
        const items = await operation()
        data_sources.push(source)
        relevant_items.push(...items.slice(0, limit).map(data => ({ type, data })))
        parts.push(source + ': ' + items.length + '.')
        if (source === 'grades') {
          for (const course of named) {
            const grades = await get_grades(course.id)
            relevant_items.push(...grades.map(grade => ({ type: 'grade_item', data: { course: course.fullname, ...grade } })))
          }
        }
      } catch (error) {
        parts.push(`Could not fetch ${source}: ${error.message}`)
      }
    }
    return { question, answer: parts.filter(Boolean).join(' ') || 'No relevant information found.', data_sources, relevant_items }
  }
  return { get_actionable_tasks, get_overdue_assignments, semester_dashboard, daily_briefing, weekly_review, get_study_load, ask_moodle }
}
