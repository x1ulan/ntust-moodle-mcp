export class FileReadError extends Error {}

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

export async function pagedText(label, length, read, pages, limit, offset = 0) {
  const indexes = parsePages(pages, length)
  const blocks = []
  const shown = []
  const missing = []
  let continuation
  let used = 0
  let next
  for (const [position, index] of indexes.entries()) {
    let body = (await read(index)).trim()
    const blank = label === 'Page' && (!body || body === String(index + 1))
    if (blank) body = '[Page ' + (index + 1) + ' has no body text. See page image.]'
    const block = `--- ${label} ${index + 1} ---\n${body}\n`
    const characters = [...block].slice(position ? 0 : offset)
    if (!characters.length) throw new FileReadError('offset is past the end of this page')
    if (blank && (!shown.length || used + characters.length <= limit)) missing.push(index + 1)
    if (used + characters.length > limit) {
      if (!shown.length) {
        blocks.push(characters.slice(0, limit).join(''))
        shown.push(index)
        continuation = offset + limit
      } else {
        next = index
      }
      break
    }
    blocks.push(characters.join(''))
    shown.push(index)
    used += characters.length + 1
  }
  const type = label.toLowerCase() + (shown.length === 1 ? '' : 's')
  let details = `Showing ${type} ${ranges(shown)} of ${length}.`
  if (next !== undefined) details += ` Truncated at ${limit} characters; call again with pages="${next + 1}-" for the rest.`
  const text = blocks.join('\n')
  if (continuation) details += ' Truncated. Repeat the same selection with offset=' + continuation + '.'
  if (missing.length) details += ' No body text on pages ' + missing.join(', ') + '.'
  return { details, text, missing }
}

export async function attachPages(result, numbers, render) {
  if (!numbers.length) return result
  const selection = numbers.slice(0, 5).join(',')
  try {
    const rendered = await render(selection)
    result.images = rendered.images
    result.details += ' ' + rendered.details
  } catch {
    result.details += ' Image rendering unavailable.'
  }
  const rest = numbers.slice(result.images?.length ?? 0)
  if (rest.length) result.details += ' Retry with as_images=true and pages="' + rest.slice(0, 5).join(',') + '".'
  return result
}
