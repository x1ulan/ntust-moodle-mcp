import { Buffer } from 'node:buffer'
import { digest, exclusive, optional } from './cache.js'

export function documentKey(account, course, file) {
  const id = digest(account, course, file.moduleid, file.filepath, file.filename)
  const version = digest('math-pages-v2', id, file.timemodified, file.filesize)
  return { id, version, path: account + '/' + id + '/' + version + '.json' }
}

export async function extractPdf(env, bytes) {
  const result = await env.AI.toMarkdown({
    name: 'document.pdf', blob: new Blob([bytes], { type: 'application/pdf' }),
  }, { pdf: { metadata: false } })
  if (result.format === 'error' || typeof result.data !== 'string') throw new Error('Cloudflare PDF conversion failed')
  const text = cleanMarkdown(result.data)
  const formulas = text.includes('[See PDF image]')
  const binary = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length)
  const inspect = !text.trim() || formulas || binary.includes('/Image') || binary.includes(' BI ') || binary.includes('/ObjStm')
  return { text, inspect, formulas, details: text.trim() ? 'PDF converted to Markdown.' : 'No text layer. Use as_images=true.' }
}

export function cleanMarkdown(markdown) {
  const unwrap = value => value.replace(/^(\$\$?)\s*\{\{([^{}]+)\}\}\s*\1$/, '$1$2$1')
  let fence
  return markdown.split('\n').map(line => {
    const marker = line.trimStart().match(/^(?:```|~~~)/)?.[0]
    if (marker) {
      if (!fence || fence === marker) fence = fence ? null : marker
      return line
    }
    if (fence) return line
    return line.replace(/`[^`]*`|!\[([^\]]*)\]\((?:[^()\n]|\([^()\n]*\))*\)|\${1,2}[^$\n]+\${1,2}/g, (token, alt) => {
      if (token.startsWith('`')) return token
      if (alt !== undefined) {
        const value = alt.trim()
        if (!value || /^(?:image|picture|figure|formula|equation|math|圖片|公式)[\s_#.-]*\d*$/i.test(value)) return '[See PDF image]'
        return unwrap(value)
      }
      return unwrap(token)
    })
  }).join('\n')
}

export async function cachedDocument(moodle, course, file, load) {
  const { env } = moodle
  if (!env.DOCUMENTS || !file.timemodified) return load()
  const account = await moodle.account()
  const { path, version } = documentKey(account, course, file)
  const cached = await optional(async () => (await env.DOCUMENTS.get(path))?.json())
  if (cached) {
    moodle.metrics.hits++
    return cached
  }
  return exclusive(env, account, 'parse:' + version, async () => {
    const result = await load()
    if (result.text && result.text.length <= 1000000) {
      await optional(() => env.DOCUMENTS.put(path, JSON.stringify(result)))
    }
    return result
  })
}
