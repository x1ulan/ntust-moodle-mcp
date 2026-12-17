import { FileReadError } from './pages.js'

const MIB = 1024 * 1024
const replyLimit = 140_000

function characterSlice(text, offset, limit) {
  if (!/[\uD800-\uDBFF]/.test(text)) return { part: text.slice(offset, offset + limit), length: text.length }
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

function textResult(full, offset, limit) {
  const { part, length } = characterSlice(full, offset, limit)
  if (offset && offset >= length) throw new FileReadError(`offset ${offset} is past the end of the text (${length} characters)`)
  const end = Math.min(offset + limit, length)
  const more = end < length ? ` Truncated; call again with offset=${end} for the rest.` : ''
  return { details: `Characters ${offset}-${end} of ${length}.${more}`, text: part }
}

const textBlock = text => ({ type: 'text', text })

export function fileTools(reader) {
  async function read_course_file(courseid, moduleid, filename, filepath, pages, offset = 0, asImages = false) {
    const file = await reader.select(courseid, moduleid, filename, filepath)
    const { metadata } = file
    const start = Math.max(0, offset)
    const result = await reader.read(file, { pages, offset: start, limit: replyLimit, asImages })
    const size = metadata.filesize >= MIB ? `${(metadata.filesize / MIB).toFixed(1)} MiB` : `${(metadata.filesize / 1024).toFixed(0)} KiB`
    const heading = `File: ${metadata.filename} (${metadata.mimetype || 'unknown type'}, ${size}) - course ${courseid}, module ${moduleid} "${metadata.module}", section "${metadata.section}"`
    const slice = result.fullText === undefined ? undefined : textResult(result.fullText, start, replyLimit)
    const text = slice?.text ?? result.text
    const header = [heading, result.details, slice?.details, result.supplement?.details]
      .filter(Boolean).join('\n')
    const images = result.image ? [result.image] : result.images ?? result.supplement?.images ?? []
    return [textBlock(header + (text === undefined ? '' : '\n\n' + text)), ...images]
  }
  return { list_course_files: reader.list, read_course_file }
}
