import assert from 'node:assert/strict'
import test from 'node:test'
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv'
import { createApp } from '../server/app.js'
import { createFileReader } from '../server/file-reader.js'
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
const readerUrl = 'https://reader.example.test/read'
const readerEnv = { ...env, MOODLE_FILE_READER_URL: readerUrl, MOODLE_FILE_READER_TOKEN: 'reader-secret' }

function fixture({ extraFiles = [], time = () => now } = {}) {
  const courseFiles = new Map([...files, ...extraFiles])
  const reader = createFileReader(readerEnv.MOODLE_FILE_READER_TOKEN)
  const calls = []
  const app = createApp({
    clock: () => time() * 1000,
    async fetcher(url, options) {
      assert.equal(options.method, 'POST')
      assert.equal(options.redirect, 'manual')
      if (url.href === readerUrl) {
        assert.ok(options.body instanceof ReadableStream)
        assert.equal(options.headers.authorization, 'Bearer reader-secret')
        calls.push('file-reader')
        return reader.fetch(new Request(url, options))
      }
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
        case 'core_course_get_contents': return Response.json([{ section: 1, name: 'Distributed systems', modules: [{
          id: 9, name: 'Lecture notes', modname: 'folder', contents: [...courseFiles, ['foreign.txt'], ['redirect.txt']].map(([filename, data]) => ({
            type: 'file', filename, filesize: data?.length ?? 0, filepath: '/', timemodified: now - 100,
            fileurl: `https://${filename === 'foreign.txt' ? 'outside' : 'moodle'}.example.test/webservice/pluginfile.php/42/${filename}?wstoken=hidden`,
          })),
        }] }])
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
  assert.doesNotMatch(JSON.stringify(await call('get_course_content', { courseid: 1 })), /wstoken|hidden/)
  for (const [name, message] of [['foreign.txt', /Only this Moodle site/], ['redirect.txt', /HTTP 302/]]) {
    const result = await call('read_course_file', { courseid: 1, moduleid: 9, filename: name })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, message)
  }
  assert.equal(calls.some(path => path.endsWith('foreign.txt')), false)
})

test('streams the complete original over 25 MiB and rejects tampered or expired download links', async () => {
  const original = simplePdf(26 * 1024 * 1024)
  let time = now
  const { app, call, calls } = fixture({ extraFiles: [['large.pdf', original]], time: () => time })
  const args = { courseid: 1, moduleid: 9, filename: 'large.pdf' }
  const link = (await call('get_course_file_download', args)).structuredContent
  assert.equal(link.filesize, original.length)
  assert.equal(calls.some(path => path.endsWith('/large.pdf')), false)
  assert.doesNotMatch(link.url, /moodle-secret|private-access/)
  const url = new URL(link.url)
  const signature = url.searchParams.get('signature')
  url.searchParams.set('signature', (signature[0] === 'a' ? 'b' : 'a') + signature.slice(1))
  assert.equal((await app.request(url.href, {}, env)).status, 403)
  const response = await app.request(link.url, {}, env)
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-disposition'), /attachment; filename="large.pdf"/)
  assert.equal(response.headers.get('cache-control'), 'private, no-store')
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), original)
  time += 300
  assert.equal((await app.request(link.url, {}, env)).status, 403)
})

test('sends a large original to the configured reader and returns only the selected page', async () => {
  const original = simplePdf(26 * 1024 * 1024)
  const { call, calls } = fixture({ extraFiles: [['large.pdf', original]] })
  const args = { courseid: 1, moduleid: 9, filename: 'large.pdf', pages: '1' }
  const unconfigured = await call('read_course_file', args)
  assert.equal(unconfigured.isError, true)
  assert.match(unconfigured.content[0].text, /get_course_file_download/)
  const extracted = await call('read_course_file', args, readerEnv)
  assert.notEqual(extracted.isError, true, extracted.content[0].text)
  assert.match(extracted.content[0].text, /Showing pages 1 of 1/)
  assert.match(extracted.content[0].text, /Moodle PDF sample/)
  assert.equal(calls.filter(path => path === 'file-reader').length, 1)
})
