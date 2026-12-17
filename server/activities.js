import { parseDocument } from 'htmlparser2'
import { arrayParams } from './moodle.js'

const operations = new Map([
  ["quiz", ["mod_quiz_get_quizzes_by_courses", "quizzes"]],
  ["assign", ["mod_assign_get_assignments", "courses"]],
  ["forum", ["mod_forum_get_forums_by_courses", "None"]],
  ["page", ["mod_page_get_pages_by_courses", "pages"]],
  ["lesson", ["mod_lesson_get_lessons_by_courses", "lessons"]],
  ["choice", ["mod_choice_get_choices_by_courses", "choices"]],
  ["feedback", ["mod_feedback_get_feedbacks_by_courses", "feedbacks"]],
  ["url", ["mod_url_get_urls_by_courses", "urls"]],
  ["resource", ["mod_resource_get_resources_by_courses", "resources"]],
  ["label", ["mod_label_get_labels_by_courses", "labels"]],
  ["book", ["mod_book_get_books_by_courses", "books"]],
  ["folder", ["mod_folder_get_folders_by_courses", "folders"]],
  ["glossary", ["mod_glossary_get_glossaries_by_courses", "glossaries"]],
  ["workshop", ["mod_workshop_get_workshops_by_courses", "workshops"]],
  ["h5pactivity", ["mod_h5pactivity_get_h5pactivities_by_courses", "h5pactivities"]],
  ["scorm", ["mod_scorm_get_scorms_by_courses", "scorms"]],
  ["data", ["mod_data_get_databases_by_courses", "databases"]],
  ["wiki", ["mod_wiki_get_wikis_by_courses", "wikis"]],
  ["survey", ["mod_survey_get_surveys_by_courses", "surveys"]],
  ["lti", ["mod_lti_get_ltis_by_courses", "ltis"]],
  ["chat", ["mod_chat_get_chats_by_courses", "chats"]],
  ["imscp", ["mod_imscp_get_imscps_by_courses", "imscps"]],
  ["bigbluebuttonbn", ["mod_bigbluebuttonbn_get_bigbluebuttonbns_by_courses", "bigbluebuttonbns"]],
])
const labels = {
  "allowsubmissionsfromdate": "Opens",
  "timeopen": "Opens",
  "available": "Opens",
  "openingtime": "Opens",
  "timeavailablefrom": "Opens",
  "submissionstart": "Submissions open",
  "duedate": "Due",
  "timeclose": "Closes",
  "deadline": "Closes",
  "closingtime": "Closes",
  "timeavailableto": "Closes",
  "submissionend": "Submissions close",
  "cutoffdate": "Cut-off",
  "assessmentstart": "Assessment opens",
  "assessmentend": "Assessment closes"
}
const dated = new Set(["assign", "bigbluebuttonbn", "chat", "choice", "data", "feedback", "forum", "h5pactivity", "lesson", "quiz", "scorm", "workshop"])

export function publicUrl(value) {
  return value?.replace(/([?&])(?:wstoken|token)=[^&#\s]*&?/gi, '$1').replace(/[?&]$/, '')
}

export function plain(html) {
  if (!html) return null
  function visit(node) {
    if (node.type === 'text') return node.data
    const tag = node.name
    if (['script', 'style', 'template', 'noscript'].includes(tag)) return ''
    const text = node.children?.map(visit).join('') ?? ''
    if (tag === 'img' && node.attribs.alt) return '[image: ' + node.attribs.alt + ']'
    if (tag === 'a' && /^https?:/.test(node.attribs.href) && node.attribs.href !== text) {
      return text + ' (' + publicUrl(node.attribs.href) + ')'
    }
    if (tag === 'li') return '\n- ' + text
    if (tag === 'td' || tag === 'th') return text.trim().replace(/\n+/g, ' / ') + ' | '
    if (tag === 'tr') return '\n' + text.trim().replace(/ \|$/, '') + '\n'
    if (['br', 'div', 'ul', 'ol'].includes(tag)) return '\n' + text + '\n'
    if (/^(p|h[1-6])$/.test(tag)) return '\n\n' + text + '\n\n'
    return text
  }
  return visit(parseDocument(html)).split('\n').map(line => line.trim().replace(/\s+/g, ' '))
    .join('\n').replace(/\n{3,}/g, '\n\n').trim() || null
}

async function instances(api, type, ids) {
  const [operation, key] = operations.get(type)
  const data = await api(operation, arrayParams('courseids', ids))
  if (type === 'assign') return data.courses?.flatMap(course => course.assignments ?? []) ?? []
  return type === 'forum' ? data : data[key] ?? []
}

function fields(module) {
  return {
    description: plain(module.description), restrictions: plain(module.availabilityinfo),
    dates: (module.dates ?? []).filter(d => d.timestamp).map(({ label = '', timestamp }) => ({ label, timestamp })),
  }
}

export async function enrich(api, courseid, sections) {
  const modules = new Map()
  const types = new Set()
  for (const section of sections) {
    section.summary = plain(section.summary)
    for (const module of section.modules) {
      Object.assign(module, fields(module))
      delete module.availabilityinfo
      modules.set(module.id, module)
      if (!module.description || (!module.dates.length && dated.has(module.modname))) types.add(module.modname)
    }
  }
  for (const type of types) {
    if (!operations.has(type) || type === 'label') continue
    for (const item of await instances(api, type, [courseid]).catch(() => [])) {
      const module = modules.get(item.coursemodule ?? item.cmid)
      if (!module) continue
      module.description ||= plain(item.intro)
      if (!module.dates.length) module.dates = Object.entries(labels)
        .filter(([key]) => item[key] > 0).map(([key, label]) => ({ label, timestamp: item[key] }))
    }
  }
  for (const module of modules.values()) {
    if (module.description?.length > 1500) {
      module.description = module.description.slice(0, 1500).trimEnd() + ' ... (get_activity_details has the full text)'
    }
  }
  return sections
}

async function quizDetails(api, quiz, notes) {
  const result = {
    timelimit_minutes: quiz.timelimit ? Math.round(quiz.timelimit / 6) / 10 : null,
    attempts_allowed: quiz.attempts || null, max_grade: quiz.grade ?? null,
    grade_method: [null, 'highest grade', 'average grade', 'first attempt', 'last attempt'][quiz.grademethod] ?? null,
    has_questions: quiz.hasquestions == null ? null : Boolean(quiz.hasquestions),
  }
  async function read(operation, params = {}) {
    try {
      return await api('mod_quiz_get_' + operation, { quizid: quiz.id, ...params })
    } catch (error) {
      notes.push(operation + ' unavailable: ' + error.message)
    }
  }
  const access = await read('quiz_access_information')
  if (access) {
    result.access_rules = (access.accessrules ?? []).map(plain)
    result.cannot_attempt_because = (access.preventaccessreasons ?? []).map(plain)
    result.can_attempt = access.canattempt
  }
  const history = await read('user_attempts', { status: 'all', includepreviews: 0 })
  if (history) result.attempts = (history.attempts ?? []).map(({ attempt, state, timestart, timefinish, sumgrades }) =>
    ({ attempt, state, timestart, timefinish, sumgrades }))
  const best = await read('user_best_grade')
  if (best) result.best_grade = best.hasgrade ? best.grade : null
  return result
}

export function activityTools(api, rawCourse) {
  async function get_activity_details(courseid, moduleid) {
    const sections = await rawCourse(courseid)
    const section = sections.find(s => s.modules?.some(m => m.id === moduleid))
    if (!section) throw new Error('Activity not found in this course. Use get_course_content to find its module id.')
    const module = section.modules.find(m => m.id === moduleid)
    const { modname, name } = module
    const result = {
      courseid, moduleid, modname, name, section: section.name, url: publicUrl(module.url) ?? null,
      visible: Boolean(module.uservisible ?? true), ...fields(module),
    }
    const notes = []
    if (operations.has(modname)) {
      const items = await instances(api, modname, [courseid]).catch(error => {
        notes.push(error.message)
        return []
      })
      const item = items.find(i => (i.coursemodule ?? i.cmid) === moduleid)
      if (item) {
        result.description = plain(item.intro) || result.description
        if (item.content) result.content = plain(item.content)
        const times = Object.entries(item).filter(([key, value]) =>
          (Object.hasOwn(labels, key) || key === 'gradingduedate') && Number.isInteger(value) && value > 0)
        if (times.length) result.times = Object.fromEntries(times)
        const files = item.introfiles?.length ? item.introfiles : item.introattachments
        if (files?.length) result.attachments = files.map(f => f.filename)
        if (modname === 'quiz') result.quiz = await quizDetails(api, item, notes)
      } else if (!notes.length) notes.push('Moodle returned no details for this activity. It may be hidden or restricted.')
    } else notes.push('Showing course page information for ' + modname)
    if (!result.description && !result.content) notes.push('This activity has no description.')
    if (notes.length) result.notes = notes
    return result
  }
  return { get_activity_details, quizzes: ids => ids.length ? instances(api, 'quiz', ids) : [] }
}
