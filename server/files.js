import { plain } from './activities.js'
import { readImage } from './images.js'
import { openPptx, readDocx, readWorkbook } from './office.js'

const MIB = 1024 * 1024
export const MAX_FILE_BYTES = 25 * MIB
const textExtensions = new Set(('srt vtt sbv ass ssa lrc txt md markdown rst csv tsv json xml yaml yml toml ini cfg conf log html htm tex bib ipynb ' +
  'py c h cc cpp cxx hpp java kt js ts jsx tsx go rs rb php cs swift m r lua hs ml scala sql sh bash ps1 bat asm ' +
  's v sv vhd vhdl mk cmake gradle dart pl jl erl ex exs').split(' '))
const textNames = new Set(['makefile', 'dockerfile', 'readme', 'license'])

export class FileReadError extends Error {}

function fileKind({ filename, mimetype }) {
  const name = filename.toLowerCase()
  const extension = /\.([^.]+)$/.exec(name)?.[1]
  const mime = mimetype.toLowerCase()
  if (['xlsx', 'xlsm'].includes(extension)) return 'xlsx'
  if (['html', 'htm', 'xhtml'].includes(extension) || ['text/html', 'application/xhtml+xml'].includes(mime)) return 'html'
  if (extension === 'pdf' || mime === 'application/pdf') return 'pdf'
  if (extension === 'docx' || extension === 'pptx') return extension
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'].includes(extension)) return 'image'
  if (textExtensions.has(extension) || textNames.has(name.replace(/\.[^.]+$/, '')) || mime.startsWith('text/')) return 'text'
  return null
}

export function parsePages(pages, total) {
  const indexes = new Set()
  if (!pages?.trim()) return Array.from({ length: total }, (_, index) => index)
  for (const raw of pages.split(',')) {
    const part = raw.trim()
    const match = /^(\d+)\s*(?:-\s*(\d+)?)?$/.exec(part)
    if (!match) throw new FileReadError(`Invalid page range "${part}"; use forms like 3, 2-5 or 1,4,7-9`)
    const start = Number(match[1])
    const end = match[2] ? Number(match[2]) : part.includes('-') ? total : start
    if (start < 1 || end < start) throw new FileReadError(`Invalid page range "${part}"`)
    for (let page = start; page <= Math.min(end, total); page++) indexes.add(page - 1)
  }
  if (!indexes.size) throw new FileReadError(`No pages in range "${pages}"; the file has ${total} page(s)`)
  return [...indexes]
}

function ranges(indexes) {
  const spans = []
  let start
  let end
  for (const page of [...indexes].sort((a, b) => a - b)) {
    if (end !== undefined && page !== end + 1) spans.push(start === end ? `${start + 1}` : `${start + 1}-${end + 1}`)
    if (end === undefined || page !== end + 1) start = page
    end = page
  }
  if (end !== undefined) spans.push(start === end ? `${start + 1}` : `${start + 1}-${end + 1}`)
  return spans.join(', ') || 'none'
}

async function pagedText(label, length, read, pages, limit) {
  const indexes = parsePages(pages, length)
  const blocks = []
  const shown = []
  let used = 0
  let next
  for (const [position, index] of indexes.entries()) {
    const block = `--- ${label} ${index + 1} ---\n${(await read(index)).trim()}\n`
    const characters = [...block]
    if (used + characters.length > limit) {
      if (!shown.length) {
        blocks.push(characters.slice(0, limit).join(''))
        shown.push(index)
        next = indexes[position + 1]
      } else {
        next = index
      }
      break
    }
    blocks.push(block)
    shown.push(index)
    used += characters.length + 1
  }
  const type = label.toLowerCase() + (shown.length === 1 ? '' : 's')
  let details = `Showing ${type} ${ranges(shown)} of ${length}.`
  if (next !== undefined) details += ` Truncated at ${limit} characters; call again with pages="${next + 1}-" for the rest.`
  const text = blocks.join('\n')
  if (label === 'Page' && !text.replace(/--- Page \d+ ---|\s/g, '')) {
    details += '\nNo text layer on these pages; the PDF is probably scanned images, so its text cannot be extracted. Call again with as_images=true.'
  }
  return { details, text }
}

async function readPdf(data, pages, limit) {
  const { getDocumentProxy } = await import('unpdf')
  let document
  try {
    document = await getDocumentProxy(data, { useWasm: false, isEvalSupported: false, enableXfa: false })
    return await pagedText('Page', document.numPages, async index => {
      const page = await document.getPage(index + 1)
      try {
        const { items } = await page.getTextContent()
        return items.map(item => item.str === undefined ? '' : item.str + (item.hasEOL ? '\n' : ' ')).join('')
      } finally {
        page.cleanup()
      }
    }, pages, limit)
  } catch (error) {
    if (error.name === 'PasswordException') throw new FileReadError('The PDF is password protected')
    throw error
  } finally {
    await document?.loadingTask.destroy()
  }
}

function readText(data) {
  for (const encoding of ['utf-8', 'big5', 'gb18030']) {
    try {
      return new TextDecoder(encoding, { fatal: true }).decode(data)
    } catch {}
  }
  return new TextDecoder().decode(data)
}

function characterSlice(text, offset, limit) {
  let start = 0
  let end = 0
  let length = 0
  for (const character of text) {
    if (length < offset) start += character.length
    if (length < offset + limit) end += character.length
    length++
  }
  return { part: text.slice(start, end), length }
}

function fileUrl(endpoint, source) {
  const url = new URL(source)
  const prefix = endpoint.pathname.replace(/\/webservice\/rest\/server\.php$/, '')
  const path = prefix + '/webservice/pluginfile.php'
  if (url.origin !== endpoint.origin || url.username || url.password ||
      (url.pathname !== path && !url.pathname.startsWith(path + '/'))) {
    throw new FileReadError("Only this Moodle site's webservice/pluginfile.php files are supported")
  }
  for (const key of [...url.searchParams.keys()]) {
    if (['token', 'wstoken'].includes(key.toLowerCase())) url.searchParams.delete(key)
  }
  url.hash = ''
  return url
}

function enforceSize(size, maxBytes, metadataSize = 0) {
  if (size > maxBytes) throw new FileReadError(`File is larger than the ${maxBytes / MIB} MiB limit`)
  if (metadataSize && size !== metadataSize) throw new FileReadError('Fetched size does not match Moodle file metadata')
}

export function boundedFileStream(body, maxBytes, metadataSize = 0) {
  let size = 0
  return body.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      size += chunk.byteLength
      if (size > maxBytes) enforceSize(size, maxBytes)
      controller.enqueue(chunk)
    },
    flush() {
      if (!size) throw new FileReadError('Moodle returned an empty file')
      enforceSize(size, maxBytes, metadataSize)
    },
  }))
}

async function checkJsonFile(body) {
  // Moodle can return a JSON service error instead of the original file.
  const reader = body.getReader()
  const prefix = new Uint8Array(2000)
  const chunks = []
  let length = 0
  try {
    while (length < prefix.length) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value)
      const slice = value.subarray(0, prefix.length - length)
      prefix.set(slice, length)
      length += slice.length
    }
    if (/^\s*\{[\s\S]*"(errorcode|exception)"/.test(new TextDecoder().decode(prefix.subarray(0, length)))) {
      throw new FileReadError('Moodle rejected the file request; check file access and service download permission')
    }
  } catch (error) {
    await reader.cancel(error).catch(() => {})
    throw error
  }
  let index = 0
  return new ReadableStream({
    async pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(chunks[index])
        chunks[index++] = null
      } else {
        const { done, value } = await reader.read()
        if (done) controller.close()
        else controller.enqueue(value)
      }
    },
    cancel(reason) { return reader.cancel(reason) },
  })
}

async function openCourseFile(moodle, { metadata, source }) {
  enforceSize(metadata.filesize, MAX_FILE_BYTES)
  const url = fileUrl(moodle.endpoint, source)
  const token = await moodle.token()
  const timeout = AbortSignal.timeout(60_000)
  const signal = moodle.signal ? AbortSignal.any([timeout, moodle.signal]) : timeout
  let response
  try {
    response = await moodle.fetcher(url, {
      method: 'POST', body: new URLSearchParams({ token }), redirect: 'manual', signal,
    })
  } catch {
    throw new FileReadError(timeout.aborted ? 'Fetching the file from Moodle took too long' : 'Fetching the file from Moodle failed due to a network error')
  }
  let body = response.body
  try {
    if (response.status !== 200) throw new FileReadError(`Moodle file request returned HTTP ${response.status}`)
    if (!body) throw new FileReadError('Moodle returned an empty file')
    const type = response.headers.get('content-type')?.split(';')[0].toLowerCase().trim()
    if (type === 'text/html' && !/\.x?html?$/i.test(metadata.filename)) {
      throw new FileReadError('Moodle returned an HTML page instead of the requested file')
    }
    const length = response.headers.get('content-length')
    if (length !== null && !response.headers.has('content-encoding')) {
      enforceSize(Number(length), MAX_FILE_BYTES, metadata.filesize)
    }
    if (['application/json', 'text/json'].includes(type)) body = await checkJsonFile(body)
    return boundedFileStream(body, MAX_FILE_BYTES, metadata.filesize)
  } catch (error) {
    await body?.cancel().catch(() => {})
    throw error
  }
}

async function renderCourseFile(kind, data, { pages, offset, limit }) {
  if (kind === 'image') return { image: await readImage(data) }
  if (kind === 'pdf') return readPdf(data, pages, limit)
  if (kind === 'pptx') {
    const slides = openPptx(data)
    return pagedText('Slide', slides.length, slides.text, pages, limit)
  }
  const readers = { docx: readDocx, xlsx: readWorkbook, html: bytes => plain(readText(bytes)) ?? '', text: readText }
  const full = readers[kind](data)
  const { part, length } = characterSlice(full, offset, limit)
  if (offset && offset >= length) throw new FileReadError(`offset ${offset} is past the end of the text (${length} characters)`)
  const end = Math.min(offset + limit, length)
  const more = end < length ? ` Truncated; call again with offset=${end} for the rest.` : ''
  return { details: `Characters ${offset}-${end} of ${length}.${more}`, text: part }
}

async function remotePdfImages(moodle, file, pages, { url, secret }) {
  const target = new URL(url)
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(target.hostname)
  if ((target.protocol !== 'https:' && !(local && target.protocol === 'http:')) || target.username || target.password) {
    throw new FileReadError('MOODLE_FILE_READER_URL must be an HTTPS URL')
  }
  const body = await openCourseFile(moodle, file)
  let response
  try {
    response = await moodle.fetcher(target, {
      method: 'POST', body, duplex: 'half', redirect: 'manual',
      headers: {
        authorization: `Bearer ${secret}`,
        'content-type': 'application/octet-stream',
        'x-moodle-file-options': JSON.stringify({ pages }),
      },
      signal: AbortSignal.any([moodle.signal ?? new AbortController().signal, AbortSignal.timeout(60_000)]),
    })
  } catch {
    await body.cancel().catch(() => {})
    throw new FileReadError('The PDF renderer could not process the Moodle download')
  }
  if (![200, 400, 413, 422].includes(response.status)) {
    await response.body?.cancel()
    throw new FileReadError(`The PDF renderer returned HTTP ${response.status}`)
  }
  const content = await new Response(boundedFileStream(response.body, 2 * MIB)).json()
  if (!response.ok) {
    throw new FileReadError(typeof content.error === 'string' ? content.error.slice(0, 500) : 'The PDF renderer rejected the document')
  }
  if (typeof content.details === 'string' && Array.isArray(content.images) &&
      content.images.length > 0 && content.images.length <= 5 && content.images.every(image => image.type === 'image' &&
        image.mimeType === 'image/jpeg' && typeof image.data === 'string')) return content
  throw new FileReadError('The PDF renderer returned an invalid response')
}

const textBlock = text => ({ type: 'text', text })

export function fileTools(moodle, rawCourse, reader, renderPages) {
  async function files(courseid) {
    if (courseid <= 0) throw new FileReadError('courseid must be positive')
    const results = []
    const sections = await rawCourse(courseid)
    const attachments = new Map()
    if (sections.some(section => section.modules?.some(module => module.modname === 'assign'))) {
      const data = await moodle.api('mod_assign_get_assignments', { 'courseids[0]': courseid }).catch(() => ({}))
      for (const course of data.courses ?? []) {
        for (const item of course.assignments ?? []) {
          attachments.set(item.cmid, (item.introattachments ?? []).map(file => ({ ...file, type: 'file' })))
        }
      }
    }
    for (const section of sections) {
      for (const module of section.modules ?? []) {
        for (const file of [...(module.contents ?? []), ...(attachments.get(module.id) ?? [])]) {
          if (file.type !== 'file' || !file.filename || !file.fileurl) continue
          const metadata = {
            moduleid: module.id, module: module.name, section: section.name, filename: file.filename,
            filepath: file.filepath ?? '/', filesize: file.filesize ?? 0, mimetype: file.mimetype ?? '',
            timemodified: file.timemodified ?? 0,
          }
          const kind = fileKind(metadata)
          results.push({ metadata: { ...metadata, readable: Boolean(kind) }, source: file.fileurl, kind })
        }
      }
    }
    return results
  }
  async function list_course_files(courseid) {
    return (await files(courseid)).map(file => file.metadata)
  }
  async function selectFile(courseid, moduleid, filename, filepath) {
    const matches = (await files(courseid)).filter(({ metadata }) => metadata.moduleid === moduleid &&
      (filename == null || metadata.filename === filename) && (filepath == null || metadata.filepath === filepath))
    if (matches.length !== 1) throw new FileReadError('File not found or ambiguous; use list_course_files and specify filename/filepath')
    return matches[0]
  }
  async function read_course_file(courseid, moduleid, filename, filepath, pages, offset = 0, max_chars = 60_000, as_images = false) {
    const file = await selectFile(courseid, moduleid, filename, filepath)
    const { metadata, kind } = file
    if (!kind) throw new FileReadError(`Cannot read "${metadata.filename}": supported types are PDF, .docx, .pptx, .xlsx, .xlsm, HTML, images and plain text or source code`)
    if (as_images && !['pdf', 'image'].includes(kind)) throw new FileReadError('as_images requires a PDF or image')
    const pdfImages = as_images && kind === 'pdf'
    if (pdfImages && !reader && !renderPages) throw new FileReadError('Configure MOODLE_FILE_READER_URL and MOODLE_FILE_READER_TOKEN for PDF images')
    const selection = kind === 'pdf' || kind === 'pptx' ? pages?.replace(/\s/g, ' ') : undefined
    if ((selection?.length ?? 0) > 1000) throw new FileReadError('Page selection is too long')
    if (selection && /[^0-9, -]/.test(selection)) throw new FileReadError('Invalid page range')
    const options = { pages: selection, offset: Math.max(0, offset), limit: Math.max(1000, Math.min(max_chars, 140_000)) }
    const size = metadata.filesize >= MIB ? `${(metadata.filesize / MIB).toFixed(1)} MiB` : `${(metadata.filesize / 1024).toFixed(0)} KiB`
    const heading = `File: ${metadata.filename} (${metadata.mimetype || 'unknown type'}, ${size}) - course ${courseid}, module ${moduleid} "${metadata.module}", section "${metadata.section}"`
    try {
      let result
      if (pdfImages && !renderPages) {
        result = await remotePdfImages(moodle, file, selection, reader)
      } else {
        const body = await openCourseFile(moodle, file)
        const data = new Uint8Array(await new Response(body).arrayBuffer())
        result = pdfImages ? await renderPages(data, selection) : await renderCourseFile(kind, data, options)
      }
      if (result.images) return [textBlock(heading + '\n' + result.details), ...result.images]
      if (result.image) return [textBlock(heading), result.image]
      return [textBlock(`${heading}\n${result.details}\n\n${result.text}`)]
    } catch (error) {
      if (error instanceof FileReadError) throw error
      throw new FileReadError(`Could not read "${metadata.filename}" as ${kind}: ${error.message}`)
    }
  }
  return { list_course_files, read_course_file }
}
