import assert from 'node:assert/strict'
import test from 'node:test'
import CFB from 'cfb'
import { zipSync, strToU8 } from 'fflate'
import { openPptx } from '../server/office.js'
import { cleanMarkdown } from '../server/documents.js'
import { pagedText } from '../server/pages.js'

test('reads embedded MathType fraction, alternate OMML and accessible fallback in slide order', () => {
  const line = code => [1, 0, 2, 0, 131, code, 0, 0]
  const body = [5, 1, 0, 6, 0, 68, 0, 0, 10, 1, 0, 3, 0, 11, 0, 0, ...line(120), ...line(121), 0, 0, 0]
  const native = Buffer.alloc(28 + body.length)
  native[0] = 28
  native.writeUInt32LE(body.length, 8)
  native.set(body, 28)
  const ole = CFB.utils.cfb_new()
  CFB.utils.cfb_add(ole, 'Equation Native', native)
  const slides = openPptx(zipSync({
    'ppt/presentation.xml': strToU8('<p:sldId r:id="a"/>'),
    'ppt/_rels/presentation.xml.rels': strToU8('<Relationship Id="a" Target="slides/a.xml"/>'),
    'ppt/slides/_rels/a.xml.rels': strToU8('<Relationship Id="b" Target="../embeddings/a.bin"/>'),
    'ppt/embeddings/a.bin': CFB.write(ole, { type: 'buffer' }),
    'ppt/slides/a.xml': strToU8(`<p:spTree>
      <mc:AlternateContent><mc:Choice><p:sp><p:txBody><a:p><a:t>IF </a:t><m:oMath><m:r><m:t>x</m:t></m:r></m:oMath></a:p></p:txBody></p:sp></mc:Choice>
      <mc:Fallback><p:pic><p:cNvPr descr="duplicate"/></p:pic></mc:Fallback></mc:AlternateContent>
      <p:graphicFrame><p:oleObj progId="Equation.DSMT4" r:id="b"/></p:graphicFrame>
      <p:graphicFrame><p:cNvPr descr="y=2"/><p:oleObj progId="MathType" r:id="c"/></p:graphicFrame></p:spTree>`),
  }))
  assert.equal(slides.text(0), 'IF x\n$\\frac{x}{y}$\ny=2')
})

test('cleans PDF math without changing LaTeX arguments, code or JSON', () => {
  const source = '![x²](img) ![formula](url) ${{x}}$ $\\frac{a}{b}$ `${{z}}$` {"x":1}'
  assert.equal(cleanMarkdown(source), 'x² [See PDF image] $x$ $\\frac{a}{b}$ `${{z}}$` {"x":1}')
})

test('can resume inside a single oversized slide', async () => {
  const read = offset => pagedText('Slide', 1, () => '文'.repeat(1100) + 'END', '', 1000, offset)
  assert.match((await read(0)).details, /offset=1000/)
  assert.match((await read(1000)).text, /END\n$/)
})
