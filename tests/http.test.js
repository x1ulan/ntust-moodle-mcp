import { handleTicket } from '../server/cache.js'
import assert from 'node:assert/strict'
import test from 'node:test'
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv'
import { createApp } from '../server/app.js'
import { renderPages } from '../server/pdf-images.js'
import { zipSync, strToU8 } from 'fflate'
import { simplePdf } from './fixtures.js'

const endpoint = 'https://moodle.example.test/webservice/rest/server.php'
const files = new Map([
  ['notes.txt', new TextEncoder().encode('a🌍c€')],
  ['lecture.docx', zipSync({
    'word/document.xml': strToU8('<w:document xmlns:w="word"><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Lecture heading</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>First cell</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Second cell</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>'),
  })],
  ['slides.pptx', zipSync({
    'ppt/presentation.xml': strToU8('<p:presentation><p:sldIdLst><p:sldId id="256" r:id="slide2"/><p:sldId id="257" r:id="slide1"/></p:sldIdLst></p:presentation>'),
    'ppt/_rels/presentation.xml.rels': strToU8('<Relationships><Relationship Id="slide1" Target="slides/slide1.xml" Type="slide"/><Relationship Id="slide2" Target="slides/slide2.xml" Type="slide"/></Relationships>'),
    'ppt/slides/slide1.xml': strToU8('<p:sld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Second slide text</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:sld>'),
    'ppt/slides/slide2.xml': strToU8('<p:sld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>First slide text</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:sld>'),
    'ppt/slides/_rels/slide2.xml.rels': strToU8('<Relationships><Relationship Id="notes" Target="../notesSlides/notesSlide1.xml" Type="notesSlide"/></Relationships>'),
    'ppt/notesSlides/notesSlide1.xml': strToU8('<p:notes><p:sp><p:nvSpPr><p:ph type="body"/></p:nvSpPr><p:txBody><a:p><a:r><a:t>Remember the demo</a:t></a:r></a:p></p:txBody></p:sp></p:notes>'),
  })],
  ['diagram.png', Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jX9sAAAAASUVORK5CYII=', 'base64'))],
  ['legacy.txt', Uint8Array.of(0xa4, 0xa4, 0xa4, 0xe5)],
])

files.set('sample.pdf', simplePdf())

const course = { id: 1, fullname: 'Distributed Systems', shortname: 'DS', progress: 25 }
const assignment = { id: 12, name: 'Design a distributed system', duedate: 1_796_400_000, cutoffdate: 1_796_500_000, intro: 'Design a distributed system. Submit a PDF report.' }
const now = 1_796_300_000
const env = { MCP_ACCESS_TOKEN: 'private-access', MOODLE_URL: endpoint, MOODLE_TOKEN: 'moodle-secret' }
function fixture({ extraFiles = [] } = {}) {
  const courseFiles = new Map([...files, ...extraFiles])
  const calls = []
  const app = createApp({
    renderPages,
    clock: () => now * 1000,
    async fetcher(url, options) {
      assert.equal(options.method, 'POST')
      assert.equal(options.redirect, 'manual')
      const query = new URLSearchParams(options.body)
      const method = url.searchParams.get('wsfunction')
      calls.push(method || url.pathname)
      assert.equal(url.searchParams.has('wstoken'), false)
      assert.equal(url.searchParams.has('token'), false)
      if (!method) {
        assert.equal(query.get('token'), env.MOODLE_TOKEN)
        const filename = url.pathname.split('/').at(-1)
        if (filename === 'redirect.txt') return new Response(null, { status: 302, headers: { location: 'https://elsewhere.example.test' } })
        return new Response(courseFiles.get(filename))
      }
      assert.equal(query.get('wstoken'), env.MOODLE_TOKEN)
      switch (method) {
        case 'core_webservice_get_site_info': return Response.json({ userid: 14 })
        case 'core_enrol_get_users_courses': return Response.json([course])
        case 'mod_assign_get_assignments': return Response.json({ courses: [{ ...course, assignments: [assignment] }] })
        case 'mod_assign_get_submission_status': return Response.json({
          lastattempt: { teamsubmission: { status: 'submitted' }, submission: { status: 'new' }, extensionduedate: null, graded: true },
        })
        case 'core_calendar_get_calendar_upcoming_view': return Response.json({ events: [{ id: 2, name: 'Lab', url: '', formattedtime: 'Friday', description: '', popupname: '' }] })
        case 'mod_quiz_get_quizzes_by_courses': return Response.json({ quizzes: [{
          coursemodule: 10, course: 1, id: 99, name: 'Final', intro: '<p>期末考</p>', timelimit: 3600,
        }] })
        case 'mod_quiz_get_quiz_access_information': return Response.json({ accessrules: ['<b>One attempt</b>'] })
        case 'mod_quiz_get_user_attempts': return Response.json({ attempts: [{ attempt: 1, state: 'finished' }] })
        case 'mod_quiz_get_user_best_grade': return Response.json({ hasgrade: true, grade: 92 })
        case 'mod_folder_get_folders_by_courses': return Response.json({ folders: [{ coursemodule: 9, intro: '<p>Notes</p>' }] })
        case 'core_course_get_contents': return Response.json([{ section: 1, name: 'Distributed systems', modules: [{
          id: 9, name: 'Lecture notes', modname: 'folder', contents: [...courseFiles, ['foreign.txt'], ['redirect.txt']].map(([filename, data]) => ({
            type: 'file', filename, filesize: data?.length ?? 0, filepath: '/', timemodified: now - 100,
            fileurl: `https://${filename === 'foreign.txt' ? 'outside' : 'moodle'}.example.test/webservice/pluginfile.php/42/${filename}?wstoken=hidden`,
          })),
        }, { id: 10, name: 'Final', modname: 'quiz' }] }])
        case 'gradereport_overview_get_course_grades': return Response.json({ grades: [{ courseid: 1, grade: 'A' }] })
        case 'gradereport_user_get_grade_items': return Response.json({ usergrades: [{ gradeitems: [{ itemname: 'Course total', gradeformatted: 'A' }] }] })
        case 'core_completion_get_course_completion_status': return Response.json({ status: [{ complete: true }, { complete: false }] })
        case 'core_course_get_updates_since': return Response.json({ instances: [{ component: 'mod_assign', timecreated: now - 10 }] })
        case 'mod_forum_get_forums_by_courses': return Response.json([{ id: 8, course: 1, type: 'news' }])
        case 'mod_forum_get_forum_discussions':
          assert.equal(query.get('page'), '0')
          return Response.json({ discussions: [{ id: 3, subject: 'Welcome', message: '<p>Hello</p>', userfullname: 'Teacher', created: now }] })
        default: throw new Error(`Unexpected Moodle function ${method}`)
      }
    },
  })
  function post(message, headers = {}, bindings = env) {
    return app.request('https://worker.example.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + env.MCP_ACCESS_TOKEN,
        'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers,
      },
      body: JSON.stringify({ jsonrpc: '2.0', ...message }),
    }, bindings)
  }
  async function call(name, args = {}, bindings = env) {
    const response = await post({ id: 2, method: 'tools/call', params: { name, arguments: args } }, {}, bindings)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    return (await response.json()).result
  }
  return { app, post, call, calls }
}

test('initializes, validates access, and lists the registered tools', async () => {
  const { app, post, call, calls } = fixture()
  const initialize = {
    id: 1, method: 'initialize',
    params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
  }
  assert.equal((await post(initialize, { authorization: '' })).status, 401)
  assert.equal((await post(initialize, { origin: 'https://untrusted.example.test' })).status, 403)
  assert.equal((await post(initialize, {}, {})).status, 503)
  const response = await post(initialize)
  assert.equal(response.status, 200)
  assert.equal(response.headers.has('mcp-session-id'), false)
  assert.equal((await response.json()).result.serverInfo.name, 'moodle-mcp')
  assert.equal((await post({ method: 'notifications/initialized' })).status, 202)
  const list = await post({ id: 2, method: 'tools/list' })
  const { tools } = (await list.json()).result
  assert.equal(tools.length, 27)
  assert.equal(tools.find(tool => tool.name === 'read_course_file').annotations.readOnlyHint, true)
  assert.match((await call('get_assignment_status', { assignid: '12' })).content[0].text, /Invalid argument/)
  assert.match((await call('get_assignment_status')).content[0].text, /Missing argument/)
  assert.deepEqual(calls, [])
  const get = await app.request('https://worker.example.test/mcp', { headers: { authorization: 'Bearer ' + env.MCP_ACCESS_TOKEN } }, env)
  assert.equal(get.status, 405)
})

test('executes each advertised tool with request-local Moodle caching', async () => {
  const { call, post, calls } = fixture()
  const response = await post({ id: 1, method: 'tools/list' })
  const { tools } = (await response.json()).result
  const validator = new AjvJsonSchemaValidator()
  for (const tool of tools) {
    const values = { courseid: 1, moduleid: 9, filename: 'notes.txt', assignid: 12, query: 'distributed', question: 'Show course deadlines' }
    const args = Object.fromEntries(Object.keys(tool.inputSchema.properties).filter(name => name in values).map(name => [name, values[name]]))
    const result = await call(tool.name, args)
    assert.notEqual(result.isError, true, `${tool.name}: ${result.content[0]?.text}`)
    if (tool.outputSchema) {
      const validation = validator.getValidator(tool.outputSchema)(result.structuredContent)
      assert.equal(validation.valid, true, `${tool.name}: ${JSON.stringify(validation)}`)
    }
  }
  const countsBefore = calls.filter(call => call === 'mod_assign_get_submission_status').length
  const result = await call('weekly_review')
  assert.ok(result.structuredContent)
  assert.equal(calls.filter(call => call === 'mod_assign_get_submission_status').length - countsBefore, 1)
  const status = (await call('get_assignment_status', { assignid: 12 })).structuredContent
  assert.equal(status.submission_status, 'submitted')
  assert.equal(status.extensionduedate, 0)
  assert.equal(status.duedate, assignment.duedate)
  assert.equal((await call('get_course_announcements')).structuredContent.result[0].message, 'Hello')
})

test('reads UTF-8 and Big5, Office documents, PDF pages, and images', async () => {
  const { call } = fixture()
  const read = (filename, extra = {}) => call('read_course_file', { courseid: 1, moduleid: 9, filename, ...extra })
  assert.match((await read('notes.txt', { offset: 1 })).content[0].text, /Characters 1-4 of 4\.\n\n🌍c€/u)
  assert.match((await read('legacy.txt')).content[0].text, /中文/u)
  assert.match((await read('lecture.docx')).content[0].text, /# Lecture heading\nFirst cell \| Second cell/)
  const slides = (await read('slides.pptx', { pages: '1' })).content[0].text
  assert.match(slides, /First slide text/)
  assert.match(slides, /Remember the demo/)
  assert.doesNotMatch(slides, /Second slide/)
  assert.match((await read('sample.pdf')).content[0].text, /Moodle PDF sample/)
  assert.equal((await read('diagram.png')).content[1].mimeType, 'image/png')
  assert.match((await read('sample.pdf', { pages: 'bad' })).content[0].text, /Invalid page range/)
})

test('strips Moodle tokens from content and refuses file redirects and foreign hosts', async () => {
  const { call, calls } = fixture()
  for (const name of ['get_course_content', 'list_course_files']) {
    assert.doesNotMatch(JSON.stringify(await call(name, { courseid: 1 })), /wstoken|hidden/)
  }
  for (const [name, message] of [['foreign.txt', /Only this Moodle site/], ['redirect.txt', /HTTP 302/]]) {
    const result = await call('read_course_file', { courseid: 1, moduleid: 9, filename: name })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, message)
  }
  assert.equal(calls.some(path => path.endsWith('foreign.txt')), false)
})

test('enforces the 25 MiB limit before fetching or rendering a PDF', async () => {
  const { call, calls } = fixture({ extraFiles: [['large.pdf', { length: 25 * 1024 * 1024 + 1 }]] })
  for (const as_images of [false, true]) {
    const result = await call('read_course_file', { courseid: 1, moduleid: 9, filename: 'large.pdf', as_images }, env)
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /25 MiB/)
  }
  assert.ok(!calls.some(path => path.endsWith('large.pdf')))
})

test('converts PDF text with Workers AI and checks live access before using R2', async () => {
  const { call, calls } = fixture()
  const data = new Map()
  let conversions = 0
  const cloud = {
    ...env,
    AI: { async toMarkdown({ blob }) {
      conversions++
      assert.equal(blob.type, 'application/pdf')
      return { format: 'markdown', data: 'Text from AI' }
    } },
    DOCUMENTS: { get: key => data.has(key) ? new Response(data.get(key)) : null, put: (key, value) => data.set(key, value) },
  }
  const args = { courseid: 1, moduleid: 9, filename: 'sample.pdf' }
  for (let i = 0; i < 2; i++) {
    const result = await call('read_course_file', args, cloud)
    assert.match(result.content[0].text, /Text from AI/)
  }
  assert.equal(conversions, 1)
  assert.equal(calls.filter(name => name === 'core_course_get_contents').length, 2)
  const page = await call('read_course_file', { ...args, pages: '1' }, cloud)
  assert.match(page.content[0].text, /Browser Run/)
})

test('renders a PDF page locally for stdio', async () => {
  const result = await renderPages(simplePdf(), '1')
  assert.equal(result.images[0].mimeType, 'image/jpeg')
  assert.match(result.images[0].data, /^\/9j\//)
})

test('looks up hidden quiz instructions, rules, attempts and grades in Chinese queries', async () => {
  const { call } = fixture()
  const details = (await call('get_activity_details', { courseid: 1, moduleid: 10 })).structuredContent
  assert.equal(details.description, '期末考')
  assert.deepEqual(details.quiz.access_rules, ['One attempt'])
  assert.equal(details.quiz.timelimit_minutes, 60)
  assert.equal(details.quiz.attempts[0].state, 'finished')
  assert.equal(details.quiz.best_grade, 92)
  const answer = (await call('ask_moodle', { question: '期末考' })).structuredContent
  assert.equal(answer.relevant_items[0].data.description, '期末考')
})

test('reads worksheets, HTML and subtitles', async () => {
  const workbook = zipSync({
    'xl/workbook.xml': strToU8('<workbook><sheets><sheet name="分數" r:id="r1"/></sheets></workbook>'),
    'xl/_rels/workbook.xml.rels': strToU8('<Relationships><Relationship Id="r1" Target="worksheets/sheet1.xml"/></Relationships>'),
    'xl/worksheets/sheet1.xml': strToU8('<worksheet><row><c t="inlineStr"><is><t>HW</t></is></c><c><v>90</v></c></row></worksheet>'),
  })
  const { call } = fixture({ extraFiles: [
    ['scores.xlsx', workbook], ['lab.html', strToU8('<script>bad()</script><p>Lab</p>')], ['lesson.srt', strToU8('積分')],
  ] })
  const read = async filename => (await call('read_course_file', { courseid: 1, moduleid: 9, filename })).content[0].text
  assert.match(await read('scores.xlsx'), /分數\nHW \| 90/)
  assert.doesNotMatch(await read('lab.html'), /bad\(\)/)
  assert.match(await read('lesson.srt'), /積分/)
})

test('shares allowlisted requests through KV across MCP calls and reports cache age', async () => {
  const { call, calls } = fixture()
  const cache = new Map()
  const bindings = {
    ...env,
    CACHE: {
      async get(key) { return cache.get(key) },
      async put(key, value) { cache.set(key, JSON.parse(value)) },
    },
  }
  const first = await call('get_my_courses', {}, bindings)
  const second = await call('get_my_courses', {}, bindings)
  assert.deepEqual(second.structuredContent, first.structuredContent)
  assert.ok(Date.parse(second._meta.oldestSnapshot))
  assert.equal(calls.filter(op => op === 'core_enrol_get_users_courses').length, 1)
  assert.equal(calls.filter(op => op === 'core_webservice_get_site_info').length, 2)
  for (const entry of cache.values()) entry.updated = 0
  await call('get_my_courses', {}, bindings)
  assert.equal(calls.filter(op => op === 'core_enrol_get_users_courses').length, 2)
})

test('limits AI intent routing to known sources and falls back on invalid labels', async () => {
  const { call } = fixture()
  const query = { question: '有什麼新鮮事' }
  const ai = label => ({ ...env, AI: { run: async () => ({ response: { labels: [label] } }) } })
  const result = await call('ask_moodle', query, ai('announcements'))
  assert.deepEqual(result.structuredContent.data_sources, ['announcements'])
  const fallback = await call('ask_moodle', query, ai('untrusted'))
  assert.deepEqual(fallback.structuredContent.data_sources, ['deadlines', 'courses'])
})

test('returns an image-only page together with text from the same PDF', async () => {
  const { call } = fixture({ extraFiles: [['mixed.pdf', simplePdf(true)]] })
  const result = await call('read_course_file', { courseid: 1, moduleid: 9, filename: 'mixed.pdf' })
  assert.match(result.content[0].text, /Moodle PDF sample/)
  assert.match(result.content[0].text, /Page 2 has no body text/)
  assert.equal(result.content[1].mimeType, 'image/jpeg')
})

test('reads long material and ignores legacy client limits', async () => {
  const { call } = fixture({ extraFiles: [['long.txt', strToU8('文'.repeat(139997) + 'END')]] })
  const read = extra => call('read_course_file', { courseid: 1, moduleid: 9, filename: 'long.txt', ...extra })
  assert.match((await read({})).content[0].text, /END$/)
  assert.match((await read({ max_chars: 22000 })).content[0].text, /END$/)
  assert.match((await read({ offset: 22000 })).content[0].text, /END$/)
})

test('original download grants expire after five minutes', async () => {
  const storage = new Map()
  storage.put = storage.set
  storage.setAlarm = storage.deleteAlarm = () => {}
  const state = { storage, blockConcurrencyWhile: work => work() }
  await handleTicket(state, '/issue', { filename: 'worksheet.docx' }, () => 0)
  assert.equal((await handleTicket(state, '/redeem', {}, () => 300000)).status, 410)
  assert.equal(storage.size, 0)
})
