import { strToU8 } from 'fflate'

export function simplePdf(mixed = false) {
  const page = 'BT /F1 12 Tf 72 720 Td (Moodle PDF sample) Tj ET'
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${page.length} >>\nstream\n${page}\nendstream`,
  ]
  if (mixed) {
    const image = 'q 200 0 0 200 10 10 cm BI /W 1 /H 1 /CS /RGB /BPC 8 ID abc EI Q'
    objects[1] = '<< /Type /Pages /Kids [3 0 R 6 0 R] /Count 2 >>'
    objects.push(objects[2].replace('5 0 R', '7 0 R'), `<< /Length ${image.length} >>\nstream\n${image}\nendstream`)
  }
  let text = '%PDF-1.4\n'
  const offsets = objects.map((object, index) => {
    const offset = text.length
    text += `${index + 1} 0 obj\n${object}\nendobj\n`
    return offset
  })
  const xref = text.length
  text += 'xref\n0 ' + (objects.length + 1) + '\n0000000000 65535 f \n' +
    offsets.map(offset => String(offset).padStart(10, '0') + ' 00000 n \n').join('') +
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return strToU8(text)
}
