import { digest, optional, exclusive } from './cache.js'
import { documentKey } from './documents.js'
import { withBrowserBudget } from './budget.js'

async function render(env, file, options) {
  const { launch } = await import('@cloudflare/puppeteer')
  return withBrowserBudget(env, async timeout => {
    const browser = await launch(env.BROWSER, {
      outboundByHost: { 'pdf.moodle.test': env.pdfSource(file) },
      guardrails: { allowedDomains: [] },
    })
    let timer
    try {
      const read = async () => {
        const page = await browser.newPage()
        const response = await page.goto('http://pdf.moodle.test/pdf/reader', { timeout: 15000 })
        if (!response?.ok()) throw new Error('PDF assets unavailable')
        return page.evaluate(args => window.readPdf(args), options)
      }
      return await Promise.race([read(), new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('PDF rendering timed out')), timeout - 5000)
      })])
    } finally {
      clearTimeout(timer)
      await browser.close()
    }
  })
}

// File selection has already checked live Moodle access. Reserve a slot for
// whole-document inspection and four bounded slots for explicit selections.
export async function browserPdf(moodle, course, file, options, run = render) {
  const { env } = moodle
  if (!env.BROWSER || !env.pdfSource) throw new Error('Page selection requires Browser Run')
  if (!env.DOCUMENTS || !file.metadata.timemodified) return run(env, file, options)
  const account = await moodle.account()
  const { id, version } = documentKey(account, course, file.metadata)
  const key = digest('pdf-render-v1', options)
  const slot = options.inspect ? 0 : 1 + parseInt(key.slice(0, 2), 16) % 4
  const path = account + '/' + id + '/' + version + '.render-' + slot
  const cached = await optional(async () => {
    const object = await env.DOCUMENTS.get(path)
    if (object?.customMetadata?.key === key) return object.json()
    await object?.body?.cancel()
  })
  if (cached) {
    moodle.metrics.hits++
    return cached
  }
  return exclusive(env, account, 'render:' + version + ':' + key, async () => {
    const result = await run(env, file, options)
    if (!result.details?.includes('Image rendering unavailable')) {
      await optional(() => env.DOCUMENTS.put(path, JSON.stringify(result), { customMetadata: { key } }))
    }
    return result
  })
}
