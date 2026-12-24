import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'
import { cleanImage, readTiff, readXmp, scanImage } from '../src/engine/image.ts'
import type { Bytes } from '../src/engine/types.ts'

const M = 'SECRETMARK'
type Part = string | number[] | Uint8Array
const cat = (...p: Part[]): Bytes => {
  const a = p.map(x => typeof x === 'string' ? Uint8Array.from(Buffer.from(x, 'latin1')) : Uint8Array.from(x))
  const out = new Uint8Array(a.reduce((n, x) => n + x.length, 0))
  a.reduce((at, x) => (out.set(x, at), at + x.length), 0)
  return out
}
const b16 = (n: number) => [n >> 8 & 255, n & 255]
const b32 = (n: number) => [...b16(n >>> 16), ...b16(n & 0xffff)]
const l32 = (n: number) => b32(n).reverse()

// big-endian TIFF: [tag, type, count, value bytes]
type Tag = [number, number, number, number[] | string]
function tiff(orientation = 6): Bytes {
  const str = (tag: number, s: string): Tag => [tag, 2, s.length + 1, s + '\0']
  const rat = (tag: number, ...v: number[]): Tag => [tag, 5, v.length, v.flatMap(n => [...b32(Math.round(n * 10000)), ...b32(10000)])]
  const chunks: Bytes[] = []
  let at = 8
  const ifd = (tags: Tag[], next = 0) => {
    const start = at, extra: Bytes[] = []
    let data = start + 2 + tags.length * 12 + 4
    const entries = tags.map(([tag, type, count, value]) => {
      const v = cat(value)
      if (v.length <= 4) return cat(b16(tag), b16(type), b32(count), v, new Array(4 - v.length).fill(0))
      const e = cat(b16(tag), b16(type), b32(count), b32(data))
      data += v.length
      extra.push(v)
      return e
    })
    const block = cat(b16(tags.length), ...entries, b32(next), ...extra)
    chunks.push(block)
    at += block.length
    return start
  }
  const gps = ifd([str(1, 'N'), rat(2, 48, 51, 30.132), str(3, 'E'), rat(4, 2, 17, 40.128)])
  const exif = ifd([str(0x9003, '2024:05:01 10:00:00'), str(0xa431, M + 'serial'), [0x927c, 7, 20, M + 'maker-note'], [0x829a, 3, 1, [0, 1]]])
  const thumb = ifd([[0x201, 4, 1, b32(8)], [0x202, 4, 1, b32(4)]])
  const first = ifd([str(0x10f, 'Apple'), str(0x110, 'iPhone 15 Pro'), [0x112, 3, 1, b16(orientation)], str(0x13b, M + 'artist'),
    [0x8769, 4, 1, b32(exif)], [0x8825, 4, 1, b32(gps)]], thumb)
  return cat('MM\0*', b32(first), ...chunks)
}

const XMP = `<x:xmpmeta><rdf:Description xmp:CreatorTool="${M}tool" xmpMM:DocumentID="${M}id"><dc:creator><rdf:Seq><rdf:li>${M} Person</rdf:li></rdf:Seq></dc:creator></rdf:Description></x:xmpmeta>`

// minimal sound v4 profile: a named desc, one XYZ tag with a tail, and a private tag
function iccProfile(name: string): Bytes {
  const wide = cat(...[...name].map(c => [0, c.charCodeAt(0)]))
  const tags: [string, Bytes][] = [
    ['desc', cat('mluc\0\0\0\0', b32(1), b32(12), 'enUS', b32(wide.length), b32(28), wide)],
    ['wtpt', cat('XYZ \0\0\0\0', b32(63190), b32(65536), b32(54061), M)],
    ['priv', cat('text\0\0\0\0', M)],
  ]
  let at = 132 + 12 * tags.length
  const index = tags.map(([sig, d]) => { const e = cat(sig, b32(at), b32(d.length)); at += d.length; return e })
  const head = cat(b32(at), M.slice(0, 4), [4, 0x30, 0, 0], 'mntrRGB XYZ ', new Array(12).fill(7), 'acsp', M, M, M, M.slice(0, 8))
  return cat(head, new Array(128 - head.length).fill(0), b32(tags.length), ...index, ...tags.map(t => t[1]))
}
const profile = iccProfile('Color LCD of Jo')
const seg = (marker: number, ...p: Part[]) => { const d = cat(...p); return cat([0xff, marker], b16(d.length + 2), d) }
const sof = seg(0xc0, [8, 0, 8, 0, 8, 1, 1, 0x11, 0])
const sos = cat(seg(0xda, [1, 1, 0, 0, 63, 0]), [0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56])
const richJpeg = () => cat([0xff, 0xd8],
  seg(0xe0, 'JFIF\0', [1, 2, 0, 0, 1, 0, 1, 1, 1], M),
  seg(0xe1, 'Exif\0\0', tiff()),
  seg(0xe1, 'http://ns.adobe.com/xap/1.0/\0', XMP),
  seg(0xe2, 'ICC_PROFILE\0', [2, 2], profile.subarray(100)),
  seg(0xe2, 'ICC_PROFILE\0', [1, 2], profile.subarray(0, 100)),
  seg(0xe2, 'MPF\0', M),
  seg(0xeb, 'JP', M),
  seg(0xed, 'Photoshop 3.0\x008BIM\x04\x04\0\0', b32(20), [0x1c, 2, 80], b16(M.length), M),
  seg(0xee, 'Adobe', [0, 100, 0, 0, 0, 0, 1], M),
  seg(0xe7, M),
  seg(0xfe, M + ' comment'),
  seg(0xdb, [0], new Array(64).fill(1)), sof, seg(0xc4, [0], new Array(16).fill(0)),
  sos, seg(0xfe, M), sos, [0xff, 0xd9], '\0\0\0\x18ftypmp42', M.repeat(200))

const chunk = (type: string, ...p: Part[]) => { const d = cat(...p), body = cat(type, d); return cat(b32(d.length), body, b32(crc32(body))) }
const PNG_SIG = '\x89PNG\r\n\x1a\n'
const richPng = () => cat(PNG_SIG,
  chunk('IHDR', b32(1), b32(1), [8, 0, 0, 0, 0]),
  chunk('gAMA', b32(45455)),
  chunk('iCCP', M, '\0\0', deflateSync(profile)),
  chunk('eXIf', tiff(8)),
  chunk('tEXt', 'parameters\0', M, ' a cat'),
  chunk('zTXt', 'Comment\0\0', deflateSync(M + 'zipped')),
  chunk('iTXt', 'XML:com.adobe.xmp\0\0\0\0\0', XMP),
  chunk('iTXt', 'prompt\0\x01\0\0\0', deflateSync(M)),
  chunk('tIME', b16(2024), [5, 1, 10, 0, 0]),
  chunk('caBX', M),
  chunk('prVt', M),
  chunk('IDAT', deflateSync(Buffer.from([0, 128]))),
  chunk('IEND'),
  chunk('IDAT', M))

const riff = (type: string, ...p: Part[]) => { const d = cat(...p); return cat(type, l32(d.length), d, new Array(d.length & 1).fill(0)) }
const webpFile = (...chunks: Part[]) => { const body = cat('WEBP', ...chunks); return cat('RIFF', l32(body.length), body) }
const richWebp = () => cat(webpFile(
  riff('VP8X', [0x3e, 0, 0, 0, 7, 0, 0, 7, 0, 0]),
  riff('ICCP', profile),
  riff('ANIM', [0, 0, 0, 0, 0, 0]),
  riff('ANMF', new Array(16).fill(0), riff('VP8L', 'pixels'), riff('JUNK', M)),
  riff('EXIF', 'Exif\0\0', tiff(3)),
  riff('XMP ', XMP),
  riff('C2PA', M),
  riff('ABCD', M)), M)

const sub = (s: string) => cat([s.length], s)
const richGif = () => cat('GIF89a', [1, 0, 1, 0, 0x80, 0, 0], [0, 0, 0, 255, 255, 255],
  [0x21, 0xff], sub('NETSCAPE2.0'), [3, 1, 0, 0, 0],
  [0x21, 0xfe], sub(M), [0],
  [0x21, 0x01, 12], new Array(12).fill(0), sub(M), [0],
  [0x21, 0xff], sub('XMP DataXMP'), XMP, [1], Array.from({ length: 256 }, (_, i) => 255 - i), [0],
  [0x21, 0xff], sub('SOMEAPP 1.0'), sub(M), [0],
  [0x21, 0xf9, 4, 0, 0, 0, 0, 0],
  [0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x44, 1, 0],
  [0x3b], M)

const fixtures = { jpeg: richJpeg(), png: richPng(), webp: richWebp(), gif: richGif() }
const has = (b: Uint8Array, s: string) => Buffer.from(b).includes(s)

for (const [name, input] of Object.entries(fixtures)) {
  test(`${name}: marker gone, clean scans empty, ids unique`, async () => {
    const found = await scanImage(input)
    assert.ok(found.length > 1)
    assert.equal(new Set(found.map(f => f.id)).size, found.length)
    assert.ok(found.every(f => f.fix === 'always' && f.evidence.length <= 300 && !/[\x00-\x1f]/.test(f.evidence)))
    assert.ok(found.some(f => f.kind === 'trailing-data' && f.severity === 'high' && / KB /.test(f.evidence)))
    const clean = await cleanImage(input)
    assert.ok(!has(clean, M))
    assert.deepEqual(await scanImage(clean), [])
    assert.deepEqual(await cleanImage(clean), clean)
  })
}

test('values are reported', async () => {
  const jpg = await scanImage(fixtures.jpeg)
  const by = (id: string) => jpg.find(f => f.id === id)?.evidence
  assert.equal(by('exif-gps'), '48.85837, 2.29448')
  assert.equal(by('exif-device'), 'Apple iPhone 15 Pro')
  assert.match(by('exif-serial')!, /SECRETMARKserial/)
  assert.equal(by('iptc-author'), M)
  for (const id of ['exif-thumbnail', 'exif-makernote', 'xmp-creator', 'mpf', 'c2pa', 'comment']) assert.ok(by(id), id)
  const png = await scanImage(fixtures.png)
  assert.equal(png.filter(f => f.kind === 'ai-prompt').length, 2)
  assert.ok(png.some(f => f.evidence.includes('zipped')))
  assert.ok(readTiff(tiff(), 'heic-').every(f => f.id.startsWith('heic-')))
  assert.equal(readXmp('<a exif:GPSLatitude="1,2N"/>', 'h-')[0].id, 'h-xmp-gps')
  assert.equal(readTiff(cat('MM\0*', b32(9999)))[0].id, 'exif-damaged')
})

test('orientation survives', async () => {
  const has6 = (b: Uint8Array, o: number) => has(b, Buffer.from([1, 0x12, 0, 3, 0, 0, 0, 1, 0, o]) as unknown as string)
  assert.ok(has6(await cleanImage(fixtures.jpeg), 6))
  const png = await cleanImage(fixtures.png)
  assert.ok(has6(png, 8))
  const at = Buffer.from(png).indexOf('eXIf')
  assert.equal(Buffer.from(png).readUInt32BE(at + 30), crc32(png.subarray(at, at + 30)))
  const webp = await cleanImage(fixtures.webp)
  assert.ok(has6(webp, 3))
  assert.equal(webp[20], 0x3a)
  assert.equal(Buffer.from(webp).readUInt32LE(4), webp.length - 8)
})

test('truncated JPEG still cleans; unsupported input throws', async () => {
  const cut = fixtures.jpeg.slice(0, Buffer.from(fixtures.jpeg).lastIndexOf(Buffer.from([0xff, 0xd9])) - 3)
  assert.deepEqual(await scanImage(await cleanImage(cut)), [])
  await assert.rejects(cleanImage(cat('not a picture')), /not a JPEG/)
})

test('zip bomb and floods stay bounded', async () => {
  const bomb = cat(PNG_SIG, chunk('IHDR', new Array(13).fill(1)),
    ...Array.from({ length: 100 }, () => chunk('zTXt', 'a\0\0', deflateSync(Buffer.alloc(8 << 20)))).slice(0, 40),
    ...Array.from({ length: 5000 }, (_, i) => chunk('tEXt', `k\0${i}`)), chunk('IDAT', 'x'), chunk('IEND'))
  assert.ok((await scanImage(bomb)).length < 60)
})

async function survives(input: Bytes) {
  let clean: Bytes
  try {
    clean = await cleanImage(input)
  } catch (e) {
    assert.ok(e instanceof Error && e.constructor === Error && e.message, String((e as Error).stack))
    return
  }
  assert.deepEqual(await scanImage(clean), [])
}

test('truncation at every byte', async () => {
  for (const input of Object.values(fixtures)) for (let n = 0; n <= input.length; n++) await survives(input.slice(0, n))
})

test('random mutation fuzz', async () => {
  let seed = 1234
  const rnd = (n: number) => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % n
  for (const input of Object.values(fixtures)) {
    for (let i = 0; i < 600; i++) {
      const b = input.slice()
      for (let k = rnd(6); k >= 0; k--) {
        const at = (seed >>> 8) % b.length
        rnd(2) ? b[at] = (rnd(1 << 16) >> 8) : b.set([255, 255, 255, 255].slice(0, b.length - at), at)
        rnd(b.length)
      }
      await survives(b)
    }
  }
})

test('real files keep identical pixels', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'unsaid-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const ff = (...a: string[]) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...a], { stdio: ['ignore', 'pipe', 'pipe'] }).toString()
  try { ff('-version') } catch { return t.skip('no ffmpeg') }
  const md5 = (f: string) => ff('-i', f, '-f', 'rawvideo', '-pix_fmt', 'rgba', '-f', 'md5', '-')
  let tested = 0
  for (const [ext, extra] of [['jpg', []], ['png', []], ['gif', []], ['webp', []]] as const) {
    const a = join(dir, `a.${ext}`), b = join(dir, `b.${ext}`)
    try {
      ff('-f', 'lavfi', '-i', 'testsrc=size=64x48:rate=5', '-frames:v', ext === 'gif' ? '3' : '1', '-metadata', `comment=${M}`, ...extra, a)
    } catch { continue } // encoder not built in
    let bytes = new Uint8Array(readFileSync(a))
    if (ext === 'jpg') bytes = cat(bytes.subarray(0, 2), seg(0xe1, 'Exif\0\0', tiff(1)), bytes.subarray(2), M)
    writeFileSync(a, bytes)
    const clean = await cleanImage(bytes)
    writeFileSync(b, clean)
    assert.ok(!has(clean, M), ext)
    assert.deepEqual(await scanImage(clean), [], ext)
    assert.equal(md5(b), md5(a), ext)
    tested++
  }
  assert.ok(tested >= 2)
})

test('colour profiles are rebuilt, bad ones dropped', async () => {
  const found = await scanImage(fixtures.jpeg)
  assert.equal(found.find(f => f.id === 'icc-name')?.evidence, 'Color LCD of Jo')
  assert.ok(!has(await cleanImage(fixtures.webp), M))
  const jpg = (...p: Part[]) => cat([0xff, 0xd8], ...p, sos, [0xff, 0xd9])
  const app2 = (seq: number, total: number, d: Part) => seg(0xe2, 'ICC_PROFILE\0', [seq, total], d)
  for (const bad of [app2(1, 1, cat(profile, M)), app2(1, 1, M), cat(app2(1, 1, profile), app2(2, 1, M))]) {
    const clean = await cleanImage(jpg(bad))
    assert.ok(!has(clean, M) && !has(clean, 'ICC_PROFILE'))
    assert.ok((await scanImage(jpg(bad))).some(f => f.id === 'icc-unusual'))
  }
  const generic = await scanImage(jpg(app2(1, 1, iccProfile('sRGB IEC61966-2.1'))))
  assert.ok(!generic.some(f => f.id === 'icc-name'))
})

test('a real colour profile: identical pixels', async t => {
  const system = '/System/Library/ColorSync/Profiles/'
  const dir = mkdtempSync(join(tmpdir(), 'unsaid-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const run = (cmd: string, ...a: string[]) => execFileSync(cmd, a, { stdio: ['ignore', 'pipe', 'pipe'] }).toString()
  try { run('ffmpeg', '-version'); run('sips', '--version'); readFileSync(system + 'Display P3.icc') } catch { return t.skip('needs ffmpeg, sips and system profiles') }
  // compare after colour management (to sRGB), so a changed profile would show
  const md5 = (f: string) => {
    run('sips', '-m', system + 'sRGB Profile.icc', f, '-s', 'format', 'png', '--out', f + '.srgb.png')
    return run('ffmpeg', '-v', 'error', '-i', f + '.srgb.png', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-f', 'md5', '-')
  }
  let embedded = 0
  for (const icc of ['Display P3', 'sRGB Profile', 'AdobeRGB1998', 'Generic RGB Profile', 'Generic Gray Profile']) {
    for (const ext of icc.includes('Gray') ? ['png'] : ['jpg', 'png']) { // ffmpeg writes no grayscale JPEG
      const raw = join(dir, `raw.${ext}`), a = join(dir, `a.${ext}`), b = join(dir, `b.${ext}`)
      run('ffmpeg', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=64x48', '-frames:v', '1', '-pix_fmt', icc.includes('Gray') ? 'gray' : ext === 'jpg' ? 'yuvj420p' : 'rgb24', raw)
      run('sips', '-e', system + icc + '.icc', raw, '--out', a)
      const clean = await cleanImage(new Uint8Array(readFileSync(a)))
      writeFileSync(b, clean)
      const marker = ext === 'jpg' ? 'ICC_PROFILE' : 'iCCP'
      // sips leaves the profile out for plain sRGB
      assert.equal(has(clean, marker), has(readFileSync(a), marker), `${icc} ${ext} kept`)
      if (has(clean, marker)) embedded++
      assert.deepEqual(await scanImage(clean), [], `${icc} ${ext}`)
      assert.deepEqual(await cleanImage(clean), clean, `${icc} ${ext}`)
      assert.equal(md5(b), md5(a), `${icc} ${ext}`)
    }
  }
  assert.ok(embedded >= 6, `${embedded}`)
})
