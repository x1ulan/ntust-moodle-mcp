import { Buffer } from 'node:buffer'

const MAX_EDGE = 1568
const MAX_BYTES = 1024 * 1024
// Leave room for RGBA decoding, resizing, and the Worker runtime within 128 MiB.
const MAX_PIXELS = 10_000_000

function dimensions(data) {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  const ascii = (offset, length) => String.fromCharCode(...data.subarray(offset, offset + length))
  if (data[0] === 0x89 && ascii(1, 3) === 'PNG') return [view.getUint32(16), view.getUint32(20), 'png']
  if (ascii(0, 3) === 'GIF') return [view.getUint16(6, true), view.getUint16(8, true), 'gif']
  if (ascii(0, 2) === 'BM') {
    if (view.getUint32(14, true) === 12) return [view.getUint16(18, true), view.getUint16(20, true), 'bmp']
    return [view.getInt32(18, true), Math.abs(view.getInt32(22, true)), 'bmp']
  }
  if (ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WEBP') {
    const chunk = ascii(12, 4)
    if (chunk === 'VP8X') {
      const uint24 = offset => data[offset] | data[offset + 1] << 8 | data[offset + 2] << 16
      return [uint24(24) + 1, uint24(27) + 1, 'webp']
    }
    if (chunk === 'VP8L') {
      const bits = view.getUint32(21, true)
      return [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1, 'webp']
    }
    if (chunk === 'VP8 ') return [view.getUint16(26, true) & 0x3fff, view.getUint16(28, true) & 0x3fff, 'webp']
  }
  if (view.getUint16(0) === 0xffd8) {
    for (let offset = 2; offset + 8 < data.length;) {
      if (data[offset++] !== 0xff) break
      while (data[offset] === 0xff) offset++
      const marker = data[offset++]
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return [view.getUint16(offset + 5), view.getUint16(offset + 3), 'jpeg']
      }
      const length = view.getUint16(offset)
      if (length < 2) break
      offset += length
    }
  }
  throw new Error('Unsupported or malformed image')
}

function image(data, format) {
  return { type: 'image', mimeType: 'image/' + format, data: Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('base64') }
}

export async function readImage(data) {
  const [width, height, format] = dimensions(data)
  if (!width || width < 0 || !height || height < 0 || width * height > MAX_PIXELS) throw new Error('Image exceeds the 10 megapixel processing limit')
  if (format !== 'bmp' && Math.max(width, height) <= MAX_EDGE && data.byteLength <= MAX_BYTES) return image(data, format)

  const { Jimp } = await import('jimp')
  let picture
  if (format === 'webp') {
    const decoded = await decodeWebp(data)
    picture = new Jimp({ width: decoded.width, height: decoded.height, data: Buffer.from(decoded.data) })
  } else {
    picture = await Jimp.fromBuffer(Buffer.from(data.buffer, data.byteOffset, data.byteLength))
  }
  if (Math.max(picture.width, picture.height) > MAX_EDGE) picture.scaleToFit({ w: MAX_EDGE, h: MAX_EDGE })
  if (format !== 'jpeg') {
    const png = await picture.getBuffer('image/png')
    if (png.length <= MAX_BYTES) return image(png, 'png')
  }
  while (true) {
    for (const quality of [85, 70, 55]) {
      const jpeg = await picture.getBuffer('image/jpeg', { quality })
      if (jpeg.length <= MAX_BYTES) return image(jpeg, 'jpeg')
    }
    picture.scale(0.75)
  }
}

async function decodeWebp(data) {
  if (globalThis.navigator?.userAgent === 'Cloudflare-Workers') {
    return (await import('./webp.js')).decodeWebp(data)
  }
  const { readFile } = await import('node:fs/promises')
  const { default: decode, init } = await import('@jsquash/webp/decode.js')
  const bytes = await readFile(new URL(import.meta.resolve('@jsquash/webp/codec/dec/webp_dec.wasm')))
  await init(await WebAssembly.compile(bytes))
  return decode(data)
}
