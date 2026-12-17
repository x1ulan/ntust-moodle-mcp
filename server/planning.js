import { labelsFor } from './classify.js'
import { plain, publicUrl } from './activities.js'
import { DAY, bestEffort, normalize } from './courses.js'
import { MoodleError } from './moodle.js'

const categories = {
  format: '格式 字數 頁數 字型 format length words pages font size spacing margin apa mla chicago harvard docx pdf pptx zip формат обсяг сторінк шрифт'.split(' '),
  evaluation: '評分 配分 評量 比例 grade score rubric criteria evaluat assess mark weight percent point bonus penalty оцінк бал критер штра'.split(' '),
  deadline: ['截止', '期限', '繳交時間', 'deadline', 'due', 'submit by', 'no later than', 'before', 'дедлайн', 'до', 'не пізніш'],
  deliverable: 'submit write create develop design implement build prepare present report essay paper project portfolio зда напиш створ розроб підготув звіт'.split(' '),
  constraint: ['不得', '禁止', '限制', '至少', '最多', 'must', 'should', 'required', 'mandatory', 'must not', 'do not', 'cannot', 'limit', 'maximum',
    'minimum', 'at least', 'no more than', "обов’язк", "обов'язк", 'необхід', 'заборон', 'ліміт', 'максимум', 'мінімум'],
}
const contains = (text, keywords) => keywords.some(word => text.includes(word))
const clean = (text = '') => text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
const stopWords = new Set('the a an and or but in on at to for of with by from is are was were be been being have has had do does did will would could should may might shall can this that these those it its not no lab hw homework task assignment project work exercise lesson лаб практ завдання робота'.split(' '))
const words = text => (text.toLowerCase().match(/[a-zа-яієїґ]{3,}|[\u3400-\u9fff]{2,}/g) ?? [])
const score = (text, keys) => keys.filter(word => text.toLowerCase().includes(word)).length / Math.max(keys.length, 1)

function classify(text) {
  if (/^(繳交期限|截止|deadline|due date)/.test(text)) return 'deadline'
  if (/^(檔案格式|格式|format)/.test(text)) return 'format'
  if (/嚴禁|禁止|不得|抄襲|plagiar/.test(text)) return 'constraint'
  if (/\d+\s*[%％]|佔分|占分|評分|配分|\d+\s*pts/.test(text)) return 'evaluation'
  return Object.keys(categories).find(key => contains(text, categories[key])) ?? 'deliverable'
}

function requirements(intro) {
  return (intro ?? '').split(/(?<=[.!?])\s+|[。！？；\n]+/).map(text => text.trim()).filter(text => text.length >= 2).map(requirement => {
    const lower = requirement.toLowerCase()
    const category = classify(lower)
    let priority = 'optional'
    if (contains(lower, ['嚴禁', '僅接受', '必須', '務必', '不得', '須', 'must', 'required', 'mandatory', "обов'язк"])) priority = 'must'
    else if (contains(lower, ['建議', '應', 'should', 'recommend', 'бажано'])) priority = 'should'
    return { requirement, category, priority, source: 'intro' }
  })
}

export function planningTools(tools, now, moodle) {
  async function assignment(id, operation) {
    const item = (await tools.get_assignments()).find(candidate => candidate.id === id)
    if (!item) throw new MoodleError('not_found', `Assignment ${id} not found`, operation)
    return item
  }
  const title = item => ({ assignment_id: item.id, assignment_name: item.name, course_name: item.coursename })
  const formattedDue = item => item.duedate > 0 ? tools.time.isoTime(item.duedate) : null
  const remaining = item => item.duedate > 0 ? Math.floor((item.duedate - now) / DAY) : null
  const sections = item => bestEffort(() => tools.get_course_content(item.courseid), [])
  async function extract(item) {
    const reqs = requirements(item.intro)
    const unclear = reqs.filter(row => row.category === 'deliverable' && !contains(row.requirement.toLowerCase(), categories.deliverable))
    const labels = await labelsFor(moodle, unclear.map(row => row.requirement), Object.keys(categories),
      'Classify these assignment requirements by their primary purpose.')
    labels.forEach((category, i) => { unclear[i].category = category })
    const intro = item.intro ? clean(item.intro) : null
    const select = category => reqs.filter(req => req.category === category).map(req => req.requirement)
    const deliverables = select('deliverable')
    const constraints = select('constraint')
    const evaluation_criteria = select('evaluation')
    const deadlines = select('deadline')
    if (item.duedate > 0) deadlines.push(`Official due date: ${formattedDue(item)}`)
    if (!deliverables.length && intro) deliverables.push(item.name)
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
    const materials = await bestEffort(() => find_relevant_materials(id), null)
    const { requirements: reqs } = await extract(item)
    return {
      ...title(item), status: status?.submission_status ?? null, submitted: status?.submitted ?? false, graded: status?.graded ?? false,
      duedate: item.duedate, duedate_formatted: formattedDue(item), days_remaining: remaining(item),
      is_overdue: !item.grade_only && item.duedate > 0 && item.duedate < now && !status?.submitted,
      intro_length: [...(item.intro ?? '')].length, has_intro: Boolean(item.intro?.trim()),
      requirements_count: reqs.length, requirements: reqs.slice(0, 10),
      relevant_materials_count: materials?.total_count ?? 0,
      course_progress: progress.find(course => course.courseid === item.courseid)?.progress_percentage ?? null,
      course_grade: grades.find(grade => grade.grade && grade.itemname?.toLowerCase().includes(item.name.toLowerCase()))?.grade ?? null,
    }
  }
  async function find_relevant_materials(id) {
    const item = await assignment(id, 'find_relevant_materials')
    const keys = words(item.name).filter(word => !stopWords.has(word))
    const all = item.intro ? [...new Set([...keys, ...words(clean(item.intro)).slice(0, 20)])] : keys
    const raw = await bestEffort(() => tools.rawCourse(item.courseid), [])
    const home = raw.findIndex(section => section.modules?.some(m =>
      m.modname === 'assign' && (m.instance === id || m.id === item.cmid)))
    const types = new Set(['resource', 'url', 'page', 'folder', 'book', 'imscp', 'label'])
    const siblings = raw[home]?.modules ?? []
    const nearby = home > 0 && (siblings.filter(m => m.modname === 'assign').length < 3 ||
      siblings.some(m => types.has(m.modname) && m.modname !== 'label'))
    const content = item.attachments.map(filename => ({
      title: filename, type: 'attachment', course_name: item.coursename, relevance_score: 1,
      url: publicUrl(siblings.find(m => m.id === item.cmid)?.url) ?? null,
      description: 'read_course_file(' + JSON.stringify({ courseid: item.courseid, moduleid: item.cmid, filename }) + ')',
      section: raw[home]?.name ?? null, reason: 'attached to the assignment',
    }))
    for (const [index, section] of raw.entries()) {
      for (const module of section.modules ?? []) {
        if (!types.has(module.modname) || module.uservisible === false) continue
        const description = plain(module.description)
        const text = normalize([section.name, module.name, description, ...(module.contents ?? []).map(f => f.filename)].join(' '))
        const shared = all.filter(word => text.includes(word))
        const reasons = []
        let proximity = 0
        if (nearby && index > 0) {
          const distance = home - index
          if (distance >= 0 && distance <= 3) {
            proximity = 1 / (distance + 1)
            reasons.push(distance ? distance + ' section(s) before the assignment' : 'in the same section as the assignment')
          } else if (distance === -1) {
            proximity = 0.125
            reasons.push('in the section after the assignment')
          }
        }
        if (shared.length) reasons.push('shares: ' + shared.slice(0, 5).join(', '))
        if (!reasons.length || (module.modname === 'label' && !shared.length)) continue
        const relevance = nearby ? 0.6 * proximity + 0.4 * score(text, all) : score(text, all)
        content.push({
          title: module.name || section.name, type: module.modname, course_name: item.coursename,
          relevance_score: Number(relevance.toFixed(2)), url: publicUrl(module.url) ?? null, description,
          section: section.name, reason: reasons.join('; '),
        })
      }
    }
    const course_content_items = content.sort((a, b) => b.relevance_score - a.relevance_score).slice(0, 10)
    const query = keys.length ? keys.slice(0, 5).join(' ') : item.name
    const results = await bestEffort(() => tools.search_course_materials(query), [])
    const search_results = results.slice(0, 10).map(result => ({
      title: result.title, type: 'search_result', course_name: result.course_name || item.coursename,
      relevance_score: Number(score(`${result.title} ${result.content}`, all).toFixed(2)),
      url: result.url ?? null, description: result.content ?? null, section: null,
    }))
    return { ...title(item), course_content_items, search_results, total_count: course_content_items.length + search_results.length }
  }
  async function decompose_task(id) {
    const item = await assignment(id, 'decompose_task')
    const { deliverables, evaluation_criteria } = await extract(item)
    const parts = evaluation_criteria.filter(text => /^第.+部分|[\d]+[%％]|\d+ (points|pts)/i.test(text))
    const work = parts.length > 1 ? parts : deliverables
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
    for (const deliverable of work.slice(0, 10)) {
      const short = deliverable.length > 60 ? deliverable.slice(0, 60) + '...' : deliverable
      dependencies = [add((work === parts ? 'Work on: ' : 'Complete: ') + short, `Work on deliverable: ${deliverable}. Follow the format and quality requirements specified in the assignment.`, 'high', dependencies, 'writing')]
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
      else if (days === 0) risk_factors.push('Very tight deadline — less than 1 day remaining')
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
