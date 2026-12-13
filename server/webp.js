import decode, { init } from '@jsquash/webp/decode.js'
import module from '@jsquash/webp/codec/dec/webp_dec.wasm'

export async function decodeWebp(data) {
  // The decoder constructs an ImageData even though only its pixels are needed.
  globalThis.ImageData ??= class ImageData {
    constructor(data, width, height) {
      Object.assign(this, { data, width, height })
    }
  }
  await init(module)
  return decode(data)
}
