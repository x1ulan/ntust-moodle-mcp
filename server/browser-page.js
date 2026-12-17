// Runs inside Browser Run. Only the PDF bytes and page options cross the browser boundary.
import { OPS, getDocument, GlobalWorkerOptions } from './pdf.min.mjs'
import { parsePages, pagedText, attachPages } from './pages.js'

GlobalWorkerOptions.workerSrc = './pdf.worker.min.mjs'

const imageOps = new Set([OPS.paintImageXObject, OPS.paintInlineImageXObject, OPS.paintImageMaskXObject])

async function images(pdf, pages) {
  const selected = parsePages(pages, pdf.numPages)
  const images = []
  let remaining = 1500000
  for (const index of selected.slice(0, 5)) {
    const page = await pdf.getPage(index + 1)
    const base = page.getViewport({ scale: 1 })
    const viewport = page.getViewport({ scale: 1568 / Math.max(base.width, base.height) })
    const canvas = document.createElement('canvas')
    canvas.width = Math.ceil(viewport.width)
    canvas.height = Math.ceil(viewport.height)
    await page.render({ canvas, viewport }).promise
    page.cleanup()
    let data
    for (const quality of [0.88, 0.7, 0.5, 0.3, 0.1]) {
      data = canvas.toDataURL('image/jpeg', quality).split(',')[1]
      if (data.length * 0.75 <= Math.min(remaining, 409600)) break
    }
    if (data.length * 0.75 > Math.min(remaining, 409600)) break
    remaining -= data.length * 0.75
    images.push({ type: 'image', mimeType: 'image/jpeg', data })
  }
  if (!images.length) throw new Error('PDF page exceeds image size limit')
  const numbers = selected.slice(0, images.length).map(index => index + 1)
  let details = 'Pages ' + numbers.join(', ') + ' of ' + pdf.numPages
  if (images.length < selected.length) details += ' Continue at page ' + (selected[images.length] + 1)
  return { details, images }
}

window.readPdf = async ({ pages, limit, asImages, offset, inspect, formulas }) => {
  const response = await fetch('/source')
  if (!response.ok) throw new Error('Moodle PDF unavailable')
  const data = await response.arrayBuffer()
  const task = getDocument({
    data, isEvalSupported: false, cMapPacked: true,
    cMapUrl: new URL('./cmaps/', location.href).href,
    standardFontDataUrl: new URL('./standard_fonts/', location.href).href,
    wasmUrl: new URL('./wasm/', location.href).href,
  })
  try {
    const pdf = await task.promise
    if (asImages) return await images(pdf, pages)
    const visual = []
    const result = await pagedText('Page', pdf.numPages, async index => {
      const page = await pdf.getPage(index + 1)
      const { items } = await page.getTextContent()
      if (formulas && (await page.getOperatorList()).fnArray.some(op => imageOps.has(op))) visual.push(index + 1)
      page.cleanup()
      return items.map(item => item.str === undefined ? '' : item.str + (item.hasEOL ? '\n' : ' ')).join('')
    }, pages, inspect ? Infinity : limit, offset)
    const targets = [...new Set([...result.missing, ...visual])]
    if (inspect) result.text = ''
    return await attachPages(result, targets, selection => images(pdf, selection))
  } finally {
    await task.destroy()
  }
}
