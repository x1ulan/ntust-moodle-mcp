import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { serve } from '@hono/node-server'
import { Miniflare, Response, convertV4MiniflareOptions } from 'miniflare'
import { simplePdf } from './fixtures.js'
import { createFileReader } from '../server/file-reader.js'

const site = 'https://moodle.example.test'
const endpoint = site + '/webservice/rest/server.php'

test('bundles and runs as a Worker, including SSO, durable tokens, and file extraction', { timeout: 60_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'moodle-worker-test-'))
  let runtime
  let readerServer
  let signIns = 0
  let wrongPassword = false
  let passport
  try {
    const build = spawnSync(process.execPath, [resolve('node_modules/wrangler/bin/wrangler.js'), 'deploy', '--dry-run', '--outdir', directory], {
      env: { ...process.env, WRANGLER_LOG_PATH: join(directory, 'wrangler.log'), WRANGLER_SEND_METRICS: 'false' }, encoding: 'utf8',
    })
    assert.equal(build.status, 0, build.stdout + build.stderr)
    const pdf = simplePdf()
    const largePdf = simplePdf(26 * 1024 * 1024)
    const big5 = Uint8Array.of(0xa4, 0xa4, 0xa4, 0xe5)
    const webp = Uint8Array.from(Buffer.from('UklGRnwAAABXRUJQVlA4IHAAAADQCACdASpABgIAPm02mUmkIyKhIGgAgA2JaW7hdflwH4AAAO6HVUmyYh1VJsmIdVSbJiHVUmyYh1VJsmIdVSbJiHVUmyYh1VJsmIdVSbIIAP7/KL7//8guWF1yNf//kB/yA/5Af/x8UzNKEAAAAAAA', 'base64'))
    const files = new Map([['sample.pdf', pdf], ['legacy.txt', big5], ['wide.webp', webp], ['large.pdf', largePdf]])
    const reader = createFileReader('reader-access')
    readerServer = serve({ fetch: reader.fetch, hostname: '127.0.0.1', port: 0 })
    await once(readerServer, 'listening')
    const readerUrl = `http://127.0.0.1:${readerServer.address().port}/read`
    runtime = new Miniflare(convertV4MiniflareOptions({ workers: [{
      name: 'moodle-mcp',
      modulesRoot: directory,
      modules: [{ type: 'ESModule', path: join(directory, 'index.js') },
        ...(await readdir(directory)).filter(name => name.endsWith('.wasm'))
          .map(name => ({ type: 'CompiledWasm', path: join(directory, name) }))],
      compatibilityDate: '2026-08-04',
      durableObjects: { MOODLE_AUTH: { className: 'MoodleAuth', useSQLite: true } },
      bindings: {
        MCP_ACCESS_TOKEN: 'worker-access', MOODLE_URL: endpoint,
        MOODLE_SSO_USERNAME: 'test-account', MOODLE_SSO_PASSWORD: 'test-password',
        MOODLE_FILE_READER_URL: 'https://reader.example.test/read', MOODLE_FILE_READER_TOKEN: 'reader-access',
      },
      async outboundService(request) {
        const url = new URL(request.url)
        if (url.hostname === 'reader.example.test') {
          const headers = new Headers()
          for (const name of ['authorization', 'content-type', 'x-moodle-file-options']) {
            headers.set(name, request.headers.get(name))
          }
          const result = await fetch(readerUrl, { method: request.method, headers, body: request.body, duplex: 'half' })
          return new Response(await result.text(), { status: result.status, headers: result.headers })
        }
        if (url.pathname.endsWith('/launch.php')) {
          passport = url.searchParams.get('passport')
          return new Response('<form method="POST" action="/login"><input name="Account"><input name="Password"><input name="csrf" type="hidden" value="nonce"></form>', {
            headers: { 'set-cookie': 'MoodleSession=test-session; Path=/; Secure; HttpOnly' },
          })
        }
        if (url.pathname === '/login') {
          signIns++
          assert.equal(request.headers.get('cookie'), 'MoodleSession=test-session')
          const form = new URLSearchParams(await request.text())
          assert.equal(form.get('Account'), 'test-account')
          assert.equal(form.get('Password'), 'test-password')
          assert.equal(form.get('csrf'), 'nonce')
          if (wrongPassword) return new Response('<form method="POST"><input name="Password"></form>')
          const signature = createHash('md5').update(site + passport).digest('hex')
          const payload = btoa(signature + ':::serviceToken' + signIns + ':::privateToken')
          return new Response(null, { status: 302, headers: { location: 'moodlemobile://token=' + payload } })
        }
        const form = new URLSearchParams(await request.text())
        if (url.pathname.includes('/pluginfile.php/')) {
          assert.equal(form.get('token'), 'serviceToken' + signIns)
          assert.equal(url.searchParams.has('token'), false)
          return new Response(files.get(url.pathname.split('/').at(-1)))
        }
        const token = form.get('wstoken')
        if (wrongPassword && token === 'serviceToken1') return Response.json({ errorcode: 'invalidtoken', message: 'Expired' })
        assert.equal(token, 'serviceToken' + signIns)
        switch (url.searchParams.get('wsfunction')) {
          case 'core_webservice_get_site_info': return Response.json({ userid: 3 })
          case 'core_enrol_get_users_courses': return Response.json([{ id: 1, fullname: 'Cloud Course', shortname: 'CC' }])
          case 'core_course_get_contents': return Response.json([{ name: 'Files', modules: [{
            id: 1, name: 'Files', contents: [...files].map(([filename, data]) => ({
              type: 'file', filename, filesize: data.length, fileurl: site + '/webservice/pluginfile.php/' + filename + '?token=no',
            })),
          }] }])
          default: return new Response(null, { status: 404 })
        }
      },
    }] }))
    async function call(name, args = {}) {
      const response = await runtime.dispatchFetch('http://localhost/mcp', {
        method: 'POST',
        headers: { authorization: 'Bearer worker-access', accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      })
      assert.equal(response.status, 200, await response.clone().text())
      return (await response.json()).result
    }
    const courses = await Promise.all([call('get_my_courses'), call('get_my_courses')])
    assert.equal(courses[0].structuredContent?.result[0].fullname, 'Cloud Course', courses[0].content[0].text)
    assert.equal(courses[1].structuredContent?.result[0].fullname, 'Cloud Course', courses[1].content[0].text)
    assert.equal(signIns, 1)
    for (const [filename, pattern] of [['sample.pdf', /Moodle PDF sample/], ['legacy.txt', /中文/u]]) {
      const result = await call('read_course_file', { courseid: 1, moduleid: 1, filename })
      assert.match(result.content[0].text, pattern)
    }
    const resized = await call('read_course_file', { courseid: 1, moduleid: 1, filename: 'wide.webp' })
    assert.equal(resized.content[1]?.mimeType, 'image/png', resized.content[0].text)
    assert.equal(Buffer.from(resized.content[1].data, 'base64').readUInt32BE(16), 1568)
    const largeFile = { courseid: 1, moduleid: 1, filename: 'large.pdf' }
    const downloaded = await call('get_course_file_download', largeFile)
    const response = await runtime.dispatchFetch(downloaded.structuredContent.url)
    assert.equal(response.status, 200)
    assert.equal((await response.arrayBuffer()).byteLength, largePdf.length)
    const extracted = await call('read_course_file', { ...largeFile, pages: '1' })
    assert.notEqual(extracted.isError, true, extracted.content[0].text)
    assert.match(extracted.content[0].text, /Moodle PDF sample/)
    wrongPassword = true
    const expired = await call('get_my_courses')
    assert.match(expired.content[0].text, /Moodle still rejected the refreshed token/)
    assert.equal(signIns, 1)
  } finally {
    await runtime?.dispose()
    if (readerServer) await new Promise(resolve => readerServer.close(resolve))
    await rm(directory, { recursive: true, force: true })
  }
})
