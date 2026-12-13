import { DAY, bestEffort, isoTime } from './courses.js'
import { MoodleError } from './moodle.js'

const categories = {
  format: 'format length words pages font size spacing margin apa mla chicago harvard docx pdf pptx zip формат обсяг сторінк шрифт'.split(' '),
  evaluation: 'grade score rubric criteria evaluat assess mark weight percent point bonus penalty оцінк бал критер штра'.split(' '),
  deadline: ['deadline', 'due', 'submit by', 'no later than', 'before', 'дедлайн', 'до', 'не пізніш'],
  deliverable: 'submit write create develop design implement build prepare present report essay paper project portfolio зда напиш створ розроб підготув звіт'.split(' '),
  constraint: ['must', 'should', 'required', 'mandatory', 'must not', 'do not', 'cannot', 'limit', 'maximum',
    'minimum', 'at least', 'no more than', "обов’язк", "обов'язк", 'необхід', 'заборон', 'ліміт', 'максимум', 'мінімум'],
}
const contains = (text, keywords) => keywords.some(word => text.includes(word))
const clean = (text = '') => text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
const stopWords = new Set('the a an and or but in on at to for of with by from is are was were be been being have has had do does did will would could should may might shall can this that these those it its not no lab hw homework task assignment project work exercise lesson лаб практ завдання робота'.split(' '))
const words = text => (text.toLowerCase().match(/[a-zа-яієїґ]{3,}/g) ?? [])
const score = (text, keys) => keys.filter(word => text.toLowerCase().includes(word)).length / Math.max(keys.length, 1)

function requirements(intro) {
  return clean(intro ?? '').split(/(?<=[.!?])\s+/).filter(text => text.length >= 5).map(requirement => {
    const lower = requirement.toLowerCase()
    const category = Object.keys(categories).find(key => contains(lower, categories[key])) ?? 'deliverable'
    let priority = 'optional'
    if (contains(lower, ['must', 'required', 'mandatory', "обов'язк"])) priority = 'must'
    else if (contains(lower, ['should', 'recommend', 'бажано'])) priority = 'should'
    return { requirement, category, priority, source: 'intro' }
  })
}

export function planningTools(tools, now) {
  async function assignment(id, operation) {
    const item = (await tools.get_assignments()).find(candidate => candidate.id === id)
    if (!item) throw new MoodleError('not_found', `Assignment ${id} not found`, operation)
    return item
  }
  const title = item => ({ assignment_id: item.id, assignment_name: item.name, course_name: item.coursename })
  const formattedDue = item => item.duedate > 0 ? isoTime(item.duedate) : null
  const remaining = item => item.duedate > 0 ? Math.floor((item.duedate - now) / DAY) : null
  const sections = item => bestEffort(() => tools.get_course_content(item.courseid), [])
  function extract(item) {
    const reqs = requirements(item.intro)
    const intro = item.intro ? clean(item.intro) : null
    const select = category => reqs.filter(req => req.category === category).map(req => req.requirement)
    const deliverables = select('deliverable')
    const constraints = select('constraint')
    const evaluation_criteria = select('evaluation')
    const deadlines = select('deadline')
    if (item.duedate > 0) deadlines.push(`Official due date: ${formattedDue(item)}`)
    if (!deliverables.length && intro) deliverables.push('Complete the assignment as described')
    const counts = Object.entries({ Deliverables: deliverables, Constraints: constraints, 'Evaluation criteria': evaluation_criteria, Deadlines: deadlines })
      .filter(([, entries]) => entries.length).map(([name, entries]) => `${name}: ${entries.length}`)
    const summary = `Assignment '${item.name}' in ${item.coursename}` + (counts.length ? ` — ${counts.join(', ')}` : '')
    return { ...title(item), intro, requirements: reqs, deliverables, constraints, evaluation_criteria, deadlines, summary }
  }
  async function extract_assignment_requirements(id) {
    return extract(await assignment(id, 'extract_assignment_requirements'))
  }
  async function analyze_assignment(id) {
    const item = await assignment(id, 'analyze_assignment')
    const status = await bestEffort(() => tools.get_assignment_status(id, false), null)
    const progress = await bestEffort(() => tools.get_course_progress(item.courseid), [])
    const grades = await bestEffort(() => tools.get_grades(item.courseid), [])
    const modules = (await sections(item)).flatMap(section => section.modules)
    const reqs = requirements(item.intro)
    return {
      ...title(item), status: status?.submission_status ?? null, submitted: status?.submitted ?? false, graded: status?.graded ?? false,
      duedate: item.duedate, duedate_formatted: formattedDue(item), days_remaining: remaining(item),
      is_overdue: item.duedate > 0 && item.duedate < now && !status?.submitted,
      intro_length: [...(item.intro ?? '')].length, has_intro: Boolean(item.intro?.trim()),
      requirements_count: reqs.length, requirements: reqs.slice(0, 10),
      relevant_materials_count: modules.filter(module => module.contents?.length || module.url).length,
      course_progress: progress.find(course => course.courseid === item.courseid)?.progress_percentage ?? null,
      course_grade: grades.find(grade => grade.grade && grade.itemname?.toLowerCase().includes(item.name.toLowerCase()))?.grade ?? null,
    }
  }
  async function find_relevant_materials(id) {
    const item = await assignment(id, 'find_relevant_materials')
    const keys = words(item.name).filter(word => !stopWords.has(word))
    const all = item.intro ? [...new Set([...keys, ...words(clean(item.intro)).slice(0, 20)])] : keys
    const content = []
    for (const section of await sections(item)) {
      for (const module of section.modules) {
        const matches = [`${section.name} ${module.name}`, ...(module.contents ?? []).map(file => file.filename || '')]
        const relevance = Math.max(...matches.map(text => score(text, all)))
        if (relevance > 0 || !all.length) content.push({
          title: module.name || section.name, type: module.modname ?? 'unknown', course_name: item.coursename,
          relevance_score: Number(relevance.toFixed(2)), url: module.url ?? null, description: null, section: section.name,
        })
      }
    }
    const course_content_items = content.sort((a, b) => b.relevance_score - a.relevance_score).slice(0, 20)
    const results = keys.length ? await bestEffort(() => tools.search_course_materials(keys.slice(0, 5).join(' ')), []) : []
    const search_results = results.slice(0, 10).map(result => ({
      title: result.title, type: 'search_result', course_name: result.course_name || item.coursename,
      relevance_score: Number(score(`${result.title} ${result.content}`, all).toFixed(2)),
      url: result.url ?? null, description: result.content ?? null, section: null,
    }))
    return { ...title(item), course_content_items, search_results, total_count: course_content_items.length + search_results.length }
  }
  async function decompose_task(id) {
    const item = await assignment(id, 'decompose_task')
    const { deliverables } = extract(item)
    const names = (await sections(item)).map(section => section.name).filter(Boolean)
    const subtasks = []
    function add(title, description, estimated_effort, dependencies, category) {
      const id = String(subtasks.length + 1)
      subtasks.push({ id, title, description, estimated_effort, dependencies, category })
      return id
    }
    const understand = add('Understand the assignment', `Read and analyze the assignment description for '${item.name}'. Identify all requirements, deliverables, and constraints.`, 'low', [], 'research')
    const materials = names.length ? add('Review course materials', `Study relevant course sections: ${names.slice(0, 5).join(', ')}. Take notes on key concepts related to the assignment.`, 'medium', [understand], 'research') : null
    const plan = add('Create a work plan', 'Outline the structure and approach for completing the assignment. Define milestones and allocate time.', 'low', [understand], 'review')
    let dependencies = materials ? [plan, materials] : [plan]
    for (const deliverable of deliverables.slice(0, 5)) {
      const short = deliverable.length > 60 ? deliverable.slice(0, 60) + '...' : deliverable
      dependencies = [add(`Complete: ${short}`, `Work on deliverable: ${deliverable}. Follow the format and quality requirements specified in the assignment.`, 'high', dependencies, 'writing')]
    }
    const review = add('Review and refine', 'Review all deliverables against the requirements and constraints. Check for completeness and quality.', 'medium', dependencies, 'review')
    add('Submit the assignment', `Prepare final submission and upload to Moodle before the deadline. Assignment ID: ${id}`, 'low', [review], 'submission')

    const critical_path = [understand]
    const effort = ['high', 'medium', 'low']
    while (true) {
      const next = subtasks.filter(task => task.dependencies.includes(critical_path.at(-1)))
        .sort((a, b) => effort.indexOf(a.estimated_effort) - effort.indexOf(b.estimated_effort))[0]
      if (!next) break
      critical_path.push(next.id)
    }
    const high = subtasks.filter(task => task.estimated_effort === 'high').length
    const medium = subtasks.filter(task => task.estimated_effort === 'medium').length
    return {
      ...title(item), total_subtasks: subtasks.length, subtasks, critical_path,
      estimated_total_effort: high >= 3 ? 'high' : high >= 1 || medium >= 2 ? 'medium' : 'low',
    }
  }
  async function create_implementation_plan(id) {
    const item = await assignment(id, 'create_implementation_plan')
    const decomposition = await decompose_task(id)
    const found = await bestEffort(() => find_relevant_materials(id), null)
    const materials = found?.course_content_items ?? []
    const days = remaining(item)
    const durations = days === null || days <= 0 ? ['5-10 hours', '2-5 hours', '1-2 hours']
      : days <= 1 ? ['1-2 hours', '30-60 minutes', '15-30 minutes']
        : days <= 3 ? ['3-5 hours', '1-3 hours', '30-60 minutes']
          : days <= 7 ? ['5-10 hours', '2-4 hours', '1-2 hours'] : ['1-3 days', '4-8 hours', '1-2 hours']
    const steps = decomposition.subtasks.map((task, index) => ({
      step_number: index + 1, title: task.title, description: task.description, subtask_ids: [task.id],
      estimated_duration: durations[['high', 'medium', 'low'].indexOf(task.estimated_effort)],
      resources: materials.slice(0, task.category === 'research' ? 3 : task.category === 'writing' ? 2 : 0).map(material => material.title),
    }))
    const milestones = decomposition.critical_path.map((id, index, path) => {
      const prefix = index === 0 ? '✓ Start' : index === path.length - 1 ? '🎯 Final' : '→ Checkpoint'
      return `${prefix}: ${decomposition.subtasks.find(task => task.id === id).title}`
    })
    const risk_factors = []
    if (days !== null) {
      if (days < 0) risk_factors.push(`Assignment is overdue by ${Math.abs(days)} day(s)`)
      else if (days <= 1) risk_factors.push('Very tight deadline — less than 1 day remaining')
      else if (days <= 3) risk_factors.push('Short deadline — prioritize critical path tasks')
    }
    if ((item.intro?.length ?? 0) < 50) risk_factors.push('Assignment description is minimal — clarify requirements with instructor')
    if (decomposition.estimated_total_effort === 'high') risk_factors.push('High overall effort required — start early and allocate sufficient time')
    if (!materials.length) risk_factors.push('Limited course materials found — may need external resources')
    return {
      ...title(item), duedate: item.duedate, duedate_formatted: formattedDue(item), days_remaining: days,
      total_steps: steps.length, steps, milestones, risk_factors,
    }
  }
  return { extract_assignment_requirements, analyze_assignment, find_relevant_materials, decompose_task, create_implementation_plan }
}
