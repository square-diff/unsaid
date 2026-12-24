import type { Bytes } from './types.ts'

const MAX_ENTRIES = 10_000
const MAX_TOTAL = 500 * 1024 * 1024

const CRC = new Uint32Array(256).map((_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1
  return n >>> 0
})
function crc32(b: Uint8Array): number {
  let c = 0xffffffff
  for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

async function pipe(data: Bytes, via: CompressionStream | DecompressionStream, max: number): Promise<Bytes> {
  const reader = new Blob([data]).stream().pipeThrough(via).getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.length
    if (size > max) {
      await reader.cancel()
      throw new RangeError('too big')
    }
    chunks.push(value)
  }
  return concat(chunks, size)
}

function concat(chunks: Uint8Array[], size: number): Bytes {
  const out = new Uint8Array(size)
  let at = 0
  for (const c of chunks) {
    out.set(c, at)
    at += c.length
  }
  return out
}

const damaged = () => new Error('This file is damaged: its zip container cannot be read.')

export async function readZip(bytes: Bytes): Promise<Map<string, Bytes>> {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let end = bytes.length - 22
  const stop = Math.max(0, end - 0xffff)
  while (end >= stop && v.getUint32(end, true) !== 0x06054b50) end--
  if (end < 0 || end < stop) throw damaged()
  const count = v.getUint16(end + 10, true)
  let at = v.getUint32(end + 16, true)
  if (v.getUint16(end + 4, true) || v.getUint16(end + 6, true) || v.getUint16(end + 8, true) !== count) throw new Error('Split (multi-disk) zip files are not supported.')
  if (count === 0xffff || at === 0xffffffff || (end >= 20 && v.getUint32(end - 20, true) === 0x07064b50)) throw new Error('This file uses the zip64 format, which is not supported.')
  if (count > MAX_ENTRIES) throw new Error('This file has too many parts to open safely.')

  const files = new Map<string, Bytes>()
  const seen = new Set<string>()
  let total = 0
  for (let i = 0; i < count; i++) {
    if (at + 46 > end || v.getUint32(at, true) !== 0x02014b50) throw damaged()
    const flags = v.getUint16(at + 8, true), method = v.getUint16(at + 10, true)
    const crc = v.getUint32(at + 16, true), packed = v.getUint32(at + 20, true), size = v.getUint32(at + 24, true)
    const nameLen = v.getUint16(at + 28, true), local = v.getUint32(at + 42, true)
    const name = new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLen))
    at += 46 + nameLen + v.getUint16(at + 30, true) + v.getUint16(at + 32, true)
    if (flags & 0x41) throw new Error('This file is password-protected or encrypted.')
    if (packed === 0xffffffff || size === 0xffffffff || local === 0xffffffff) throw new Error('This file uses the zip64 format, which is not supported.')
    if (/(^|[\\/])\.\.([\\/]|$)|^[\\/]|\0/.test(name)) throw new Error('This file contains unsafe file paths.')
    if (seen.has(name.toLowerCase())) throw new Error('This file is damaged: two parts have the same name.')
    seen.add(name.toLowerCase())
    if (local + 30 > bytes.length || v.getUint32(local, true) !== 0x04034b50) throw damaged()
    const start = local + 30 + v.getUint16(local + 26, true) + v.getUint16(local + 28, true)
    if (start + packed > bytes.length) throw damaged()
    const raw = bytes.subarray(start, start + packed)
    if (total + size > MAX_TOTAL) throw new Error('This file unpacks to more than 500 MB, too large to open safely.')
    let data: Bytes
    if (method === 0) data = raw.slice()
    else if (method === 8) {
      try {
        data = await pipe(raw, new DecompressionStream('deflate-raw'), Math.min(size, MAX_TOTAL - total))
      } catch {
        throw damaged()
      }
    } else throw new Error('This file uses a compression method that is not supported.')
    if (data.length !== size || crc32(data) !== crc) throw damaged()
    total += size
    files.set(name, data)
  }
  return files
}

export async function writeZip(files: Map<string, Uint8Array>): Promise<Bytes> {
  if (files.size >= 0xffff) throw new Error('Too many parts for a zip file.')
  const body: Uint8Array[] = [], dir: Uint8Array[] = []
  let offset = 0, dirSize = 0
  for (const [name, data] of files) {
    const id = new TextEncoder().encode(name)
    const packed = await pipe(data as Bytes, new CompressionStream('deflate-raw'), Infinity)
    // Fields shared by both headers, from "version needed" to "extra length".
    const head = new DataView(new ArrayBuffer(26))
    head.setUint16(0, 20, true)
    head.setUint16(2, 0x800, true)
    head.setUint16(4, 8, true)
    head.setUint16(8, 0x21, true)
    head.setUint32(10, crc32(data), true)
    head.setUint32(14, packed.length, true)
    head.setUint32(18, data.length, true)
    head.setUint16(22, id.length, true)
    const common = new Uint8Array(head.buffer)

    const local = new Uint8Array(30 + id.length)
    new DataView(local.buffer).setUint32(0, 0x04034b50, true)
    local.set(common, 4)
    local.set(id, 30)
    const entry = new Uint8Array(46 + id.length)
    const e = new DataView(entry.buffer)
    e.setUint32(0, 0x02014b50, true)
    e.setUint16(4, 20, true)
    entry.set(common, 6)
    e.setUint32(42, offset, true)
    entry.set(id, 46)

    body.push(local, packed)
    dir.push(entry)
    offset += local.length + packed.length
    dirSize += entry.length
  }
  const tail = new Uint8Array(22)
  const t = new DataView(tail.buffer)
  t.setUint32(0, 0x06054b50, true)
  t.setUint16(8, files.size, true)
  t.setUint16(10, files.size, true)
  t.setUint32(12, dirSize, true)
  t.setUint32(16, offset, true)
  return concat([...body, ...dir, tail], offset + dirSize + 22)
}
