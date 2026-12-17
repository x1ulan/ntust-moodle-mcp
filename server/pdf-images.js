import { createCanvas } from '@napi-rs/canvas'
import { fileURLToPath } from 'node:url'
import { parsePages } from './files.js'

export async function renderPages(data, pages) {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs')
  const root = new URL('../../', import.meta.resolve('pdfjs-dist/legacy/build/pdf.mjs'))
  const task = getDocument({
    data, verbosity: 0, isEvalSupported: false,
    standardFontDataUrl: fileURLToPath(new URL('standard_fonts/', root)),
    cMapUrl: fileURLToPath(new URL('cmaps/', root)), cMapPacked: true,
    wasmUrl: fileURLToPath(new URL('wasm/', root)),
  })
  try {
    const document = await task.promise
    const selected = parsePages(pages, document.numPages)
    const images = []
    let budget = 1_500_000
    for (const index of selected.slice(0, 5)) {
      if (budget < 32_000) break
      const page = await document.getPage(index + 1)
      const base = page.getViewport({ scale: 1 })
      const viewport = page.getViewport({ scale: 1568 / Math.max(base.width, base.height) })
      const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height))
      await page.render({ canvas, canvasContext: canvas.getContext('2d'), viewport }).promise
      page.cleanup()
      let jpeg
      for (const quality of [88, 76, 60, 45, 30, 15, 5]) {
        jpeg = await canvas.encode('jpeg', quality)
        if (jpeg.length <= Math.min(budget, 400 * 1024)) break
      }
      if (jpeg.length > Math.min(budget, 400 * 1024)) break
      images.push({ type: 'image', mimeType: 'image/jpeg', data: jpeg.toString('base64') })
      budget -= jpeg.length
    }
    if (!images.length) throw new Error('PDF page exceeds image size limit')
    let details = 'Pages ' + selected.slice(0, images.length).map(index => index + 1).join(', ') + ' of ' + document.numPages
    if (images.length < selected.length) details += ' Continue with as_images=true and pages="' + (selected[images.length] + 1) + '-".'
    return { details, images }
  } finally {
    await task.destroy()
  }
}
