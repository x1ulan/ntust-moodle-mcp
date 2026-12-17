import { copyFile, cp, mkdir, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.resolve('pdfjs-dist/build/pdf.mjs')))
const output = 'dist/assets/pdf'
await mkdir(output, { recursive: true })
for (const folder of ['cmaps', 'standard_fonts', 'wasm']) {
  await cp(root + folder, output + '/' + folder, { recursive: true })
}
for (const name of ['pdf.min.mjs', 'pdf.worker.min.mjs']) {
  await copyFile(root + 'build/' + name, output + '/' + name)
}
await copyFile(root + 'LICENSE', output + '/LICENSE')
await copyFile('server/pages.js', output + '/pages.js')
await copyFile('server/browser-page.js', output + '/reader.js')
await writeFile(output + '/reader.html', '<!doctype html><meta charset="utf-8"><script type="module" src="./reader.js"></script>')
await writeFile('dist/assets/_headers', `/pdf/*
  Content-Security-Policy: default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; connect-src 'self'; font-src 'self' blob: data:; img-src blob: data:
  Referrer-Policy: no-referrer
/pdf/*.mjs
  Content-Type: application/javascript
`)
