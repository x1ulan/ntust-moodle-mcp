import { mathType } from './mathtype.js'
import { strFromU8, unzipSync } from 'fflate'
import { parseDocument } from 'htmlparser2'

const children = (node, name) => (node?.children ?? []).filter(child => !name || child.name?.split(':').at(-1) === name)
const first = (node, name) => children(node, name)[0]
const content = node => node.type === 'text' ? node.data : (node.children ?? []).map(content).join('')
const attribute = (node, key) => Object.entries(node?.attribs ?? {}).find(([name]) => name.split(':').at(-1) === key)?.[1]
function named(node, name) {
  return children(node).flatMap(child => child.name?.split(':').at(-1) === name ? [child] : named(child, name))
}

function archive(data, folder) {
  let size = 0
  let binarySize = 0
  const files = unzipSync(data, {
    filter(entry) {
      if (!entry.name.startsWith(folder + '/')) return false
      const ole = /^ppt\/embeddings\/[^/]+\.bin$/i.test(entry.name)
      if (ole) {
        if (entry.originalSize > 1048576 || binarySize + entry.originalSize > 8388608) return false
        binarySize += entry.originalSize
        return true
      }
      if (!/\.(xml|rels)$/.test(entry.name)) return false
      size += entry.originalSize
      if (size > 16 * 1024 * 1024) throw new Error('Office document XML exceeds the extraction limit')
      return true
    },
  })
  const xml = path => {
    const data = files[path]
    return data ? parseDocument(strFromU8(data), { xmlMode: true }) : null
  }
  xml.bytes = path => files[path]
  return xml
}

function paragraph(node) {
  const visit = child => {
    const tag = child.name?.split(':').at(-1)
    if (tag === 'AlternateContent') return children(child, 'Choice').map(visit).find(Boolean) || children(child, 'Fallback').map(visit).join('')
    if (child.name?.startsWith('m:')) {
      const part = name => children(first(child, name)).map(visit).join('')
      if (tag === 'nary') {
        const symbol = attribute(first(first(child, 'naryPr'), 'chr'), 'val') ?? '∫'
        return symbol + part('sub').replace(/^(.+)$/, '_$1') + part('sup').replace(/^(.+)$/, '^$1') + ' ' + part('e')
      }
      if (tag === 'f') return part('num') + '/' + part('den')
      if (tag === 'rad') return '√(' + part('e') + ')'
      if (tag === 'sup' || tag === 'sub') return (tag === 'sup' ? '^' : '_') + children(child).map(visit).join('')
    }
    if (tag === 't') return content(child)
    if (tag === 'tab') return '\t'
    if (tag === 'br') return '\n'
    return (child.children ?? []).map(visit).join('')
  }
  return visit(node).trim()
}

function table(node) {
  return children(node, 'tr').map(row => children(row, 'tc')
    .map(cell => named(cell, 'p').map(paragraph).join('\n').trim()).join(' | '))
}

export function readDocx(data) {
  const xml = archive(data, 'word')
  const body = first(first(xml('word/document.xml'), 'document'), 'body')
  if (!body) throw new Error('Missing Word document body')
  const styles = new Map(named(xml('word/styles.xml'), 'style')
    .map(style => [attribute(style, 'styleId'), attribute(first(style, 'name'), 'val')]))
  const lines = []
  for (const element of children(body)) {
    const name = element.name?.split(':').at(-1)
    if (name === 'tbl') lines.push(...table(element))
    if (name === 'p') {
      const text = paragraph(element)
      if (!text) continue
      const styleId = attribute(first(first(element, 'pPr'), 'pStyle'), 'val')
      const heading = /^(?:heading)[ -]?(\d)$/i.exec(styles.get(styleId) ?? styleId ?? '')
      lines.push(heading ? '#'.repeat(Number(heading[1])) + ' ' + text : text)
    }
  }
  return lines.join('\n')
}

function relationships(xml, path) {
  const slash = path.lastIndexOf('/')
  const folder = path.slice(0, slash + 1)
  const filename = path.slice(slash + 1)
  const base = new URL(path, 'https://document.invalid')
  return new Map(named(xml(folder + '_rels/' + filename + '.rels'), 'Relationship')
    .filter(node => node.attribs.TargetMode !== 'External')
    .map(node => [node.attribs.Id, {
      type: node.attribs.Type?.split('/').at(-1),
      path: new URL(node.attribs.Target, base).pathname.slice(1),
    }]))
}

export function openPptx(data) {
  const xml = archive(data, 'ppt')
  const presentationPath = 'ppt/presentation.xml'
  const presentation = xml(presentationPath)
  if (!presentation) throw new Error('Missing PowerPoint presentation')
  const links = relationships(xml, presentationPath)
  const slides = named(presentation, 'sldId').map(slide => links.get(slide.attribs['r:id'])?.path).filter(Boolean)
  return {
    length: slides.length,
    text(index) {
      const lines = []
      const slide = xml(slides[index])
      const relations = relationships(xml, slides[index])
      function readShapes(parent) {
        for (const shape of children(parent)) {
          const tag = shape.name?.split(':').at(-1)
          if (tag === 'grpSp') { readShapes(shape); continue }
          if (tag === 'AlternateContent') {
            const before = lines.length
            for (const branch of [...children(shape, 'Choice'), ...children(shape, 'Fallback')]) {
              readShapes(branch)
              if (lines.length > before) break
            }
            continue
          }
          const objects = tag === 'oleObj' ? [shape] : named(shape, 'oleObj')
          for (const object of objects) {
            const path = relations.get(object.attribs['r:id'])?.path
            const formula = mathType(xml.bytes(path))
            if (!formula && !/equation|mathtype|dsmt/i.test([object.attribs.progId, object.attribs.name].join(' '))) continue
            const alt = named(shape, 'cNvPr').flatMap(n => [n.attribs.descr, n.attribs.title])
              .find(value => value && !/^(mathtype|equation|object)( equation)?[ 0-9]*$/i.test(value))
            lines.push(formula ? '$' + formula + '$' : alt || '[MathType equation unavailable on slide ' + (index + 1) + ']')
          }
          if (tag === 'pic') {
            const props = named(shape, 'cNvPr')[0]?.attribs
            if (props?.descr) lines.push(props.descr)
          }
          if (!first(shape, 'txBody')) {
            for (const math of named(shape, 'oMath')) lines.push(paragraph(math))
          }
          const text = named(first(shape, 'txBody'), 'p').map(paragraph).filter(Boolean).join('\n')
          if (text) lines.push(text)
          for (const node of named(first(shape, 'graphic'), 'tbl')) lines.push(...table(node))
        }
      }
      readShapes(named(slide, 'spTree')[0])
      const notes = [...relations.values()].find(link => link.type === 'notesSlide')
      if (notes) {
        const body = named(xml(notes.path), 'sp').find(shape => named(shape, 'ph').some(node => node.attribs.type === 'body'))
        const text = named(first(body, 'txBody'), 'p').map(paragraph).filter(Boolean).join('\n')
        if (text) lines.push('[Speaker notes]\n' + text)
      }
      return lines.join('\n')
    },
  }
}

export function readWorkbook(data) {
  const xml = archive(data, 'xl')
  const path = 'xl/workbook.xml'
  const workbook = xml(path)
  if (!workbook) throw new Error('Missing Excel workbook')
  const links = relationships(xml, path)
  const strings = named(xml('xl/sharedStrings.xml'), 'si').map(content)
  const styles = xml('xl/styles.xml')
  const dateFormats = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 45, 46, 47])
  for (const format of named(styles, 'numFmt')) {
    if (/[ydhs]/i.test(format.attribs.formatCode)) dateFormats.add(Number(format.attribs.numFmtId))
  }
  const dateStyles = children(named(styles, 'cellXfs')[0], 'xf').map(style => dateFormats.has(Number(style.attribs.numFmtId)))
  const epoch = /^(1|true)$/.test(named(workbook, 'workbookPr')[0]?.attribs.date1904)
    ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30)
  function cellText(cell) {
    const { t, s } = cell.attribs
    if (t === 'inlineStr') return content(cell)
    const node = first(cell, 'v')
    const value = node && content(node)
    if (!value) return ''
    if (t === 's') return strings[Number(value)] ?? ''
    if (t === 'b') return value === '1' ? 'TRUE' : 'FALSE'
    if (dateStyles[s]) return new Date(epoch + Math.round(Number(value) * 86400000)).toISOString().slice(0, 19).replace('T', ' ')
    return value
  }
  const lines = []
  for (const sheet of named(workbook, 'sheet')) {
    const link = links.get(sheet.attribs['r:id'])
    if (!link) continue
    lines.push('## Sheet: ' + sheet.attribs.name)
    for (const row of named(xml(link.path), 'row')) {
      const cells = children(row, 'c').map(cellText)
      while (cells.length && !cells.at(-1)) cells.pop()
      if (cells.length) lines.push(cells.join(' | '))
    }
  }
  return lines.join('\n')
}
