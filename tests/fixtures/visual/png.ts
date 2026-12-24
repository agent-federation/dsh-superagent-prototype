/**
 * The PNG header a capture is checked against: width, height and colour type, so a capture proves what it claims — the
 * scenario's 1440×900 RGBA viewport — instead of trusting the screenshot call's word for it.
 */
export interface PngHeader { width: number; height: number; bitDepth: number; colorType: number }

/** Read a PNG's IHDR chunk; throws when the bytes are not a PNG. */
export function pngHeader(bytes: Uint8Array): PngHeader {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  if (bytes.length < 33 || signature.some((byte, index) => bytes[index] !== byte)) throw new Error('not a PNG')
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  // The IHDR chunk follows the 8-byte signature, a 4-byte length and the 4-byte chunk type.
  return { width: view.getUint32(16), height: view.getUint32(20), bitDepth: view.getUint8(24), colorType: view.getUint8(25) }
}
