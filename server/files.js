import { browserPdf } from './browser.js'
import { cachedDocument, documentKey, extractPdf } from './documents.js'
import { FileReadError, pagedText, attachPages } from './pages.js'
import { plain } from './activities.js'
import { readImage } from './images.js'
import { openPptx, readDocx, readWorkbook } from './office.js'

export { FileReadError, parsePages } from './pages.js'

const MIB = 1024 * 1024
export const MAX_FILE_BYTES = 25 * MIB
const textExtensions = new Set(('srt vtt sbv ass ssa lrc txt md markdown rst csv tsv json xml yaml yml toml ini cfg conf log html htm tex bib ipynb ' +
  'py c h cc cpp cxx hpp java kt js ts jsx tsx go rs rb php cs swift m r lua hs ml scala sql sh bash ps1 bat asm ' +
  's v sv vhd vhdl mk cmake gradle dart pl jl erl ex exs').split(' '))
const textNames = new Set(['makefile', 'dockerfile', 'readme', 'license'])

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

async function pageContent(label, length, read, pages, limit, offset) {
  if (limit !== undefined) return pagedText(label, length, read, pages, limit, offset)
  const parts = []
  for (let index = 0; index < length; index++) parts.push(await read(index))
  return { text: parts.join('\n\n') }
}

async function readPdf(data, pages, limit, offset) {
  const { getDocumentProxy } = await import('unpdf')
  let document
  try {
    document = await getDocumentProxy(data, { useWasm: false, isEvalSupported: false, enableXfa: false })
    return await pageContent('Page', document.numPages, async index => {
      const page = await document.getPage(index + 1)
      try {
        const { items } = await page.getTextContent()
        return items.map(item => item.str === undefined ? '' : item.str + (item.hasEOL ? '\n' : ' ')).join('')
      } finally {
        page.cleanup()
      }
    }, pages, limit, offset)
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

function boundedFileStream(body, maxBytes, metadataSize = 0) {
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

export async function openCourseFile(moodle, { metadata, source }) {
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

async function renderCourseFile(kind, data, { pages, limit, offset }) {
  if (kind === 'image') return { image: await readImage(data) }
  if (kind === 'pdf') return readPdf(data, pages, limit, offset)
  if (kind === 'pptx') {
    const slides = openPptx(data)
    return pageContent('Slide', slides.length, slides.text, pages, limit, offset)
  }
  const readers = { docx: readDocx, xlsx: readWorkbook, html: bytes => plain(readText(bytes)) ?? '', text: readText }
  return { text: readers[kind](data) }
}

export function courseFiles(moodle, renderPages) {
  async function files(courseid, fresh = false) {
    if (courseid <= 0) throw new FileReadError('courseid must be positive')
    const results = []
    const sections = await moodle.api('core_course_get_contents', { courseid }, fresh)
    const attachments = new Map()
    if (sections.some(section => section.modules?.some(module => module.modname === 'assign'))) {
      const data = await moodle.api('mod_assign_get_assignments', { 'courseids[0]': courseid }, fresh).catch(error => {
        if (moodle.refresh) throw error
        return {}
      })
      for (const course of data.courses ?? []) {
        for (const item of course.assignments ?? []) {
          attachments.set(item.cmid, (item.introattachments ?? []).map(file => ({ ...file, type: 'file' })))
        }
      }
    }
    for (const section of sections) {
      if (section.uservisible === false) continue
      for (const module of section.modules ?? []) {
        if (module.uservisible === false) continue
        for (const file of [...(module.contents ?? []), ...(attachments.get(module.id) ?? [])]) {
          if (file.type !== 'file' || !file.filename || !file.fileurl) continue
          const metadata = {
            moduleid: module.id, module: module.name, section: section.name, filename: file.filename,
            filepath: file.filepath ?? '/', filesize: file.filesize ?? 0, mimetype: file.mimetype ?? '',
            timemodified: file.timemodified ?? 0,
          }
          const kind = fileKind(metadata)
          results.push({ courseid, metadata: { ...metadata, readable: Boolean(kind) }, source: file.fileurl, kind })
        }
      }
    }
    return results
  }
  async function list(courseid, fresh = false) {
    return (await files(courseid, fresh)).map(file => file.metadata)
  }
  async function resolveVersion(courseid, version) {
    const account = await moodle.account()
    const candidates = await files(courseid, true)
    return candidates.find(file => documentKey(account, courseid, file.metadata).version === version)
  }

  async function selectFile(courseid, moduleid, filename, filepath, fresh = false) {
    const matches = (await files(courseid, fresh || Boolean(moodle.env.DB || moodle.env.DOCUMENTS))).filter(({ metadata }) => metadata.moduleid === moduleid &&
      (filename == null || metadata.filename === filename) && (filepath == null || metadata.filepath === filepath))
    if (matches.length !== 1) throw new FileReadError('File not found or ambiguous; use list_course_files and specify filename/filepath')
    return matches[0]
  }
  // Omitting a reply window requests document content, without page labels or images.
  async function read(file, { pages, offset = 0, asImages = false, limit } = {}) {
    const { courseid, metadata, kind } = file
    if (!kind) throw new FileReadError(`Cannot read "${metadata.filename}": supported types are PDF, .docx, .pptx, .xlsx, .xlsm, HTML, images and plain text or source code`)
    if (asImages && !['pdf', 'image'].includes(kind)) throw new FileReadError('as_images requires a PDF or image')
    const pdfImages = asImages && kind === 'pdf'
    moodle.metrics.fileSize = metadata.filesize
    enforceSize(metadata.filesize, MAX_FILE_BYTES)
    if (pdfImages && !moodle.env.BROWSER && !renderPages) throw new FileReadError('Configure Browser Run for PDF images')
    const selection = kind === 'pdf' || kind === 'pptx' ? pages?.replace(/\s/g, ' ') : undefined
    if ((selection?.length ?? 0) > 1000) throw new FileReadError('Page selection is too long')
    if (selection && /[^0-9, -]/.test(selection)) throw new FileReadError('Invalid page range')
    const options = { pages: selection, offset: Math.max(0, offset), limit }
    try {
      const cloudPdf = kind === 'pdf' && Boolean(moodle.env.AI)
      const byPage = kind === 'pptx' || (kind === 'pdf' && (!cloudPdf || selection?.trim() || pdfImages))
      async function load() {
        if (cloudPdf && byPage) {
          moodle.metrics.parser = 'browser'
          return browserPdf(moodle, courseid, file, { ...options, asImages: pdfImages })
        }
        moodle.metrics.parser = cloudPdf ? 'toMarkdown' : kind
        const body = await openCourseFile(moodle, file)
        const data = new Uint8Array(await new Response(body).arrayBuffer())
        if (cloudPdf) {
          try {
            return await extractPdf(moodle.env, data)
          } catch (error) {
            if (limit === undefined || !moodle.env.BROWSER || !moodle.env.pdfSource) throw error
            return { text: '' }
          }
        }
        if (pdfImages) return renderPages(data, selection)
        const result = await renderCourseFile(kind, kind === 'pdf' && limit && renderPages ? data.slice() : data, options)
        if (result.missing?.length && renderPages) return attachPages(result, result.missing, pages => renderPages(data, pages))
        return result
      }
      if (!byPage && kind !== 'image') {
        const full = await cachedDocument(moodle, courseid, metadata, load)
        if (limit === undefined) return full
        if (cloudPdf && !full.text.trim() && moodle.env.BROWSER && moodle.env.pdfSource) {
          moodle.metrics.parser = 'browser'
          return browserPdf(moodle, courseid, file, options)
        }
        let supplement
        if (full.inspect && moodle.env.BROWSER && moodle.env.pdfSource && !options.offset) {
          try {
            supplement = await browserPdf(moodle, courseid, file, {
              limit: options.limit, inspect: true, formulas: full.formulas,
            })
          } catch {
            supplement = { details: 'Could not verify image pages. Retry with pages and as_images=true.' }
          }
        }
        return { fullText: full.text, details: full.details, supplement }
      }
      return await load()
    } catch (error) {
      if (error instanceof FileReadError) throw error
      throw new FileReadError(`Could not read "${metadata.filename}" as ${kind}: ${error.message}`)
    }
  }
  async function original(courseid, moduleid, filename, filepath) {
    const file = await selectFile(courseid, moduleid, filename, filepath, true)
    enforceSize(file.metadata.filesize, MAX_FILE_BYTES)
    fileUrl(moodle.endpoint, file.source)
    return file
  }
  return { list, select: selectFile, resolveVersion, read, original }
}
