import CFB from 'cfb'

// Read only Equation Native. Never execute or follow embedded OLE links.
export function mathType(bytes) {
  if (!bytes || bytes.length > 1024 * 1024 || bytes[0] !== 0xd0 || bytes[1] !== 0xcf) return
  try {
    const stream = Uint8Array.from(CFB.find(CFB.read(bytes, { type: 'array' }), 'Equation Native')?.content ?? [])
    if (!stream || stream[0] !== 28 || stream[28] !== 5) return
    const size = new DataView(stream.buffer, stream.byteOffset, stream.length).getUint32(8, true)
    if (!size || size > 65536 || size + 28 > stream.length) return
    return equation(stream.subarray(28, 28 + size))
  } catch {
    // Unsupported or damaged objects use the slide's accessible description.
    return undefined
  }
}

// MTEF 5. Reject unknown structures instead of concatenating unrelated slots.
function equation(data) {
  let pos = 5
  function byte() {
    if (pos >= data.length) throw new Error('Incomplete equation')
    return data[pos++]
  }
  const word = () => byte() + 256 * byte()
  const integer = () => { const n = byte(); return n === 255 ? word() : n }
  function string() { while (byte()) {} }
  function preferences() {
    byte()
    for (let i = 0; i < 2; i++) {
      let count = byte()
      while (count > 0) {
        const n = byte()
        if ((n & 15) === 15) count--
        if (n >= 240) count--
      }
    }
    for (let n = byte(); n; n--) if (integer()) byte()
  }
  function list(depth) {
    if (depth > 40) throw new Error('Equation nesting limit')
    const parts = []
    for (let tag = byte(); tag; tag = byte()) {
      if (tag >= 10 && tag <= 14) continue
      if (tag === 17) { integer(); string(); continue }
      if (tag === 18) { preferences(); continue }
      if (tag === 19) { string(); continue }
      if (tag === 8) { integer(); byte(); continue }
      if (tag === 15) { integer(); continue }
      const flags = byte()
      if (flags & 8) {
        const x = byte(), y = byte()
        if (x === 128 && y === 128) pos += 4
      }
      if (tag === 1 && !(flags & 6)) {
        parts.push(flags & 1 ? '' : list(depth + 1).join(''))
      } else if (tag === 2 && !(flags & 33)) {
        integer()
        const code = word()
        if (flags & 4) byte()
        if (flags & 16) word()
        if (code < 32 || (code >= 0xd800 && code < 0xf900)) throw new Error('Unknown symbol')
        parts.push(String.fromCharCode(code))
      } else if (tag === 3) {
        const selector = byte()
        const variation = byte()
        if (variation & 128) byte()
        byte()
        const slots = list(depth + 1)
        const [a, b] = slots
        if (selector === 11 && a && b) parts.push('\\frac{' + a + '}{' + b + '}')
        else if (selector === 10 && a) parts.push('\\sqrt' + (b ? '[' + b + ']' : '') + '{' + a + '}')
        else if (selector === 27 && a) parts.push('_{' + a + '}')
        else if (selector === 28 && (b || a)) parts.push('^{' + (b || a) + '}')
        else if (selector === 29 && a && b) parts.push('_{' + a + '}^{' + b + '}')
        else throw new Error('Unsupported template')
      } else throw new Error('Unsupported record')
    }
    return parts
  }
  string()
  byte()
  return list(0).join('')
}
