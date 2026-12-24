import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cleanBmff, scanBmff } from '../src/engine/bmff.ts'
import type { Bytes, Finding } from '../src/engine/types.ts'

const dir = mkdtempSync(join(tmpdir(), 'unsaid-bmff-'))
after(() => rmSync(dir, { recursive: true, force: true }))

const cat = (...parts: (Uint8Array | string | number[])[]): Bytes =>
  new Uint8Array(Buffer.concat(parts.map(p => (typeof p === 'string' ? Buffer.from(p, 'latin1') : Buffer.from(p)))))
const be = (v: number, n = 4) => Array.from({ length: n }, (_, i) => Math.floor(v / 256 ** (n - 1 - i)) % 256)
const box = (type: string, ...body: (Uint8Array | string | number[])[]) => {
  const b = cat(...body)
  return cat(be(b.length + 8), type, b)
}
const has = (bytes: Uint8Array, s: string) => Buffer.from(bytes).includes(s)
const ftyp = box('ftyp', 'isom', be(0), 'isommp42')
const hdlr = (type: string, name = '') => box('hdlr', be(0), be(0), type, be(0), be(0), be(0), name, [0])
const data = (s: string) => box('data', be(1), be(0), s)

async function roundTrip(bytes: Bytes) {
  const before = await scanBmff(bytes)
  const clean = await cleanBmff(bytes)
  assert.equal(clean.length, bytes.length)
  const rest = await scanBmff(clean)
  assert.deepEqual(rest.filter(f => f.fix !== 'manual'), [])
  assert.equal(new Set(before.map(f => f.id)).size, before.length)
  return { before, clean, rest }
}
const evidence = (fs: Finding[], kind: string) => fs.filter(f => f.kind === kind).map(f => f.evidence).join(' | ')

function movie(extraTop: Uint8Array[] = [], handlerType = 'meta') {
  const secret = 'TRACK-SECRET GPS latitude 48.1'
  const mdat = box('mdat', 'VIDEOVIDEO', secret)
  const at = ftyp.length + 8 + 10
  const trak = box('trak', box('tkhd', be(0), be(3e9), be(3e9), be(2), be(0)),
    box('mdia', box('mdhd', be(0), be(3e9), be(0)), hdlr(handlerType, 'MARKER-HDLR'),
      box('minf', box('stbl', box('stsd', be(0), be(0)), box('stsz', be(0), be(0), be(1), be(secret.length)),
        box('stsc', be(0), be(1), be(1), be(1), be(1)), box('stco', be(0), be(1), be(at))))))
  const video = box('trak', box('tkhd', be(0), be(0), be(0), be(1), be(0)),
    box('mdia', hdlr('vide'), box('minf', box('stbl', box('stsd', be(0), be(0)), box('stsz', be(0), be(10), be(1)),
      box('stsc', be(0), be(1), be(1), be(1), be(1)), box('stco', be(0), be(1), be(ftyp.length + 8))))))
  const udta = box('udta',
    box('\xa9xyz', be(18, 2), be(0x15c7, 2), '+48.8584+002.2945/'),
    box('loci', be(0), be(0, 2), 'MARKER-PLACE\0', [0], be(Math.round(2.5 * 65536)), be(Math.round(48.5 * 65536)), be(0), 'earth\0\0'))
  const meta = box('meta', hdlr('mdta'),
    box('keys', be(0), be(1), be(8 + 'com.apple.quicktime.make'.length), 'mdta', 'com.apple.quicktime.make'),
    box('ilst', box('\0\0\0\x01', data('MARKER-MAKE'))))
  const moov = box('moov', box('mvhd', be(0), be(3e9), be(3e9), be(1000), be(0)), video, trak, udta, meta)
  return cat(ftyp, mdat, moov, box('uuid', Buffer.from('be7acfcb97a942e89c71999491e3afac', 'hex'), '<x>MARKER-XMP</x>'),
    box('free', 'MARKER-FREE'), ...extraTop)
}

test('movie metadata, times and telemetry track', async () => {
  const src = movie([cat('MARKER-TRAILING')])
  const { before, clean, rest } = await roundTrip(src)
  assert.deepEqual(rest, [])
  assert.match(evidence(before, 'gps'), /48\.8584, 2\.2945/)
  assert.match(evidence(before, 'gps'), /48\.5, 2\.5/)
  assert.match(evidence(before, 'device'), /MARKER-MAKE/)
  assert.match(evidence(before, 'time'), /1999|20\d\d-/)
  assert.match(evidence(before, 'timed-metadata'), /TRACK-SECRET/)
  for (const s of ['MARKER', 'TRACK-SECRET', '+48.8584']) assert.ok(!has(clean, s), s)
  assert.ok(has(clean, 'VIDEOVIDEO'))
})

test('telemetry disguised as subtitles is removed, ordinary tracks stay', async () => {
  assert.ok(!has((await roundTrip(movie([], 'sbtl'))).clean, 'TRACK-SECRET'))
  assert.ok(has((await roundTrip(movie([], 'vide'))).clean, 'TRACK-SECRET'))
})

function fragmented(dataOffset: (moofLength: number) => number) {
  const trak = box('trak', box('tkhd', be(0), be(0), be(0), be(1), be(0)), box('mdia', hdlr('meta'), box('minf', box('stbl'))))
  const moof = (offset: number) => box('moof', box('mfhd', be(0), be(1)),
    box('traf', box('tfhd', be(0x020000), be(1)), box('trun', be(0x201), be(1), be(offset), be(12))))
  return cat(ftyp, box('moov', trak), moof(dataOffset(moof(0).length)), box('mdat', 'MARKER-FRAGM'))
}

test('timed metadata in fragments is zeroed, or reported when out of reach', async () => {
  const { clean, rest } = await roundTrip(fragmented(n => n + 8))
  assert.deepEqual(rest, [])
  assert.ok(!has(clean, 'MARKER'))
  assert.ok((await roundTrip(fragmented(() => 100000))).rest.some(f => f.fix === 'manual'))
})

test('a Node Buffer input is not modified', async () => {
  const input = Buffer.from(movie())
  await cleanBmff(input)
  assert.ok(input.includes('MARKER-MAKE'))
})

function heic(method: number, payload: Bytes, extentOffset?: number) {
  const infe = (id: number, type: string, name: string, mime = '') =>
    box('infe', be(0x02000000), be(id, 2), be(0, 2), type, name + '\0', mime)
  const build = (off: number) => cat(ftyp, box('meta', be(0), hdlr('pict'),
    box('iinf', be(0), be(2, 2), infe(1, 'hvc1', 'MARKER-NAME'), infe(2, 'mime', '', 'application/rdf+xml\0')),
    box('iloc', be(0x01000000), [0x44, 0], be(1, 2), be(2, 2), be(method, 2), be(0, 2), be(1, 2), be(off), be(payload.length)),
    box('iprp', box('ipco', box('udes', be(0), 'en\0MARKER-UDES\0\0\0'))),
    method === 1 ? box('idat', payload) : []), box('mdat', method === 1 ? [] : payload))
  const probe = build(0)
  return build(extentOffset ?? (method === 1 ? 0 : probe.length - payload.length))
}
const xmpPacket = cat('<x:xmpmeta xmlns:x="adobe:ns:meta/"><d photoshop:City="MARKER-XMP"/></x:xmpmeta>')

test('HEIF items in mdat and idat', async () => {
  for (const method of [0, 1]) {
    const { before, clean, rest } = await roundTrip(heic(method, xmpPacket))
    assert.ok(before.length >= 3)
    assert.deepEqual(rest, [])
    assert.ok(!has(clean, 'MARKER'))
  }
})

test('a hostile item extent never touches the structure and is reported as manual', async () => {
  const src = heic(0, xmpPacket, 4)
  const { clean, rest } = await roundTrip(src)
  assert.deepEqual(clean.subarray(0, ftyp.length), ftyp)
  assert.ok(rest.some(f => f.fix === 'manual'))
})

test('corrupt and foreign input throws a readable error', async () => {
  for (const bad of [cat(), cat('hello world, this is text'), ftyp, cat(ftyp, be(1), 'moov', be(2 ** 60, 8)), cat(ftyp, be(99), 'moov')]) {
    await assert.rejects(scanBmff(bad), (e: Error) => e.constructor === Error && e.message.length > 10)
    await assert.rejects(cleanBmff(bad), Error)
  }
})

async function survives(bytes: Bytes) {
  try {
    await scanBmff(bytes)
    await roundTripLoose(bytes)
  } catch (e) {
    assert.equal((e as Error).constructor, Error, (e as Error).stack)
  }
}
// Mutated files may hold overlapping structures, so only "no crash, same length" is promised.
async function roundTripLoose(bytes: Bytes) {
  assert.equal((await cleanBmff(bytes)).length, bytes.length)
}

test('truncation and seeded mutation fuzz', async () => {
  const seeds = [movie(), heic(0, xmpPacket), heic(1, xmpPacket)]
  for (const s of seeds) for (let n = 0; n < s.length; n += 3) await survives(s.slice(0, n))
  let state = 12345
  const rand = (n: number) => ((state = (Math.imul(state, 1103515245) + 12345) >>> 0) >>> 8) % n
  for (let i = 0; i < 1500; i++) {
    const s = seeds[i % 3].slice()
    for (let k = rand(6); k >= 0; k--) {
      const at = rand(s.length - 4)
      if (rand(2)) s[at] = rand(256)
      else s.set([[0, 0, 0, 0], [255, 255, 255, 255], [0, 0, 0, 1], be(rand(s.length))][rand(4)], at)
    }
    await survives(s)
  }
})

test('unreferenced mdat bytes are removed; with untrustworthy tables they are only reported', async () => {
  const gap = 'MARKER-GAP-between-the-samples'
  const make = (saio: boolean) => {
    const stbl = box('stbl', box('stsd', be(0), be(0)), box('stsz', be(0), be(10), be(1)), box('stsc', be(0), be(1), be(1), be(1), be(1)),
      box('stco', be(0), be(1), be(ftyp.length + 8)), saio ? box('saio', be(0), be(0)) : [])
    return cat(ftyp, box('mdat', 'VIDEOVIDEO', gap), box('moov', box('trak', box('mdia', hdlr('vide'), box('minf', stbl)))))
  }
  const sure = await roundTrip(make(false))
  assert.ok(!has(sure.clean, 'MARKER') && has(sure.clean, 'VIDEOVIDEO'))
  const unsure = await roundTrip(make(true))
  assert.ok(has(unsure.clean, gap) && unsure.rest.some(f => f.fix === 'manual'))
})

test('unknown sample-entry children and ICC text are blanked, codec settings stay', async () => {
  const entry = box('avc1', Array(78).fill(0), box('avcC', 'KEEP-AVCC'), box('zzzz', 'MARKER-EXT'), box('colr', 'prof', 'MARKER-ICC'))
  const moov = box('moov', box('trak', box('mdia', hdlr('vide'), box('minf', box('stbl', box('stsd', be(0), be(1), entry))))))
  const { clean, rest } = await roundTrip(cat(ftyp, moov))
  assert.deepEqual(rest, [])
  assert.ok(!has(clean, 'MARKER') && has(clean, 'KEEP-AVCC'))
})

// ---- real files ----

const run = (cmd: string, args: string[]) => execFileSync(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] })
const works = (cmd: string, args: string[]) => { try { run(cmd, args); return true } catch { return false } }
const ffmpeg = works('ffmpeg', ['-version'])
const sips = works('/usr/bin/sips', ['--version'])

const src = ['-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=5:duration=1', '-f', 'lavfi', '-i', 'sine=duration=1']
const tags = ['-metadata', 'location=+48.8584+002.2945/', '-metadata', 'title=MARKER-TITLE', '-metadata', 'artist=MARKER-ARTIST',
  '-metadata', 'creation_time=2024-05-05T10:00:00Z', '-metadata', 'comment=MARKER-COMMENT']
const qt = ['-metadata', 'com.apple.quicktime.make=MARKER-MAKE', '-metadata', 'com.apple.quicktime.location.ISO6709=+48.8584+002.2945/']
const variants: [string, string[]][] = [
  ['a.mp4', [...tags]],
  ['b.mp4', [...tags, ...qt, '-movflags', 'use_metadata_tags+faststart']],
  ['c.mov', [...tags, ...qt, '-movflags', 'use_metadata_tags', '-timecode', '10:11:12:00']],
  ['d.m4a', ['-vn', ...tags]],
  ['e.mp4', [...tags, '-movflags', 'frag_keyframe+empty_moov']],
  ['f.mp4', [...tags, '-movflags', 'frag_keyframe+empty_moov+default_base_moof']],
]
const frames = (file: string) => run('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:v?', '-map', '0:a?', '-f', 'md5', '-']).toString()

const h264 = ['-c:v', 'libx264', '-c:a', 'aac']
const hevc = ['-c:v', 'libx265', '-x265-params', 'log-level=error', '-c:a', 'aac']
for (const [codec, args2] of [['h264', h264], ['hevc', hevc]] as const) {
  for (const ext of ['mp4', 'mov']) {
    variants.push([`${codec}.${ext}`, [...args2, ...tags]])
    variants.push([`${codec}-fast.${ext}`, [...args2, ...tags, '-movflags', 'faststart']])
    variants.push([`${codec}-frag.${ext}`, [...args2, ...tags, '-movflags', 'frag_keyframe+empty_moov']])
  }
}
variants.push(['pcm.mov', ['-c:a', 'pcm_s16le', ...tags]])

for (const [name, args] of variants) {
  test(`ffmpeg ${name}`, { skip: !ffmpeg }, async () => {
    const file = join(dir, name), out = join(dir, 'clean-' + name)
    run('ffmpeg', ['-v', 'error', ...src, ...args, '-y', file])
    const bytes = new Uint8Array(readFileSync(file))
    const { before, clean, rest } = await roundTrip(bytes)
    assert.deepEqual(rest, [])
    writeFileSync(out, clean)
    assert.equal(frames(out), frames(file))
    assert.ok(before.length, 'found nothing')
    assert.ok(!before.some(f => /Leftover|no track/.test(f.title + f.evidence)), 'healthy media reported as leftover')
    for (const s of ['MARKER', '48.8584']) assert.ok(!has(clean, s), s)
  })
}

test('sips HEIC and AVIF keep their pixels', { skip: !sips || !ffmpeg }, async () => {
  const jpg = join(dir, 'in.jpg')
  run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=640x480', '-frames:v', '1', '-y', jpg])
  // A minimal EXIF block so that the HEIC has something to hide.
  const tiff = cat('MM', be(42, 2), be(8), be(1, 2), be(0x010f, 2), be(2, 2), be(12), be(26), be(0), 'MARKER-MAKE\0')
  const exif = cat([0xff, 0xe1], be(tiff.length + 8, 2), 'Exif\0\0', tiff)
  const plain = readFileSync(jpg)
  writeFileSync(jpg, cat(plain.subarray(0, 2), exif, plain.subarray(2)))
  // and a second input that carries a named ICC profile
  const profiled = join(dir, 'icc.jpg')
  run('/usr/bin/sips', ['-m', '/System/Library/ColorSync/Profiles/Display P3.icc', jpg, '--out', profiled])
  for (const [input, format] of [[jpg, 'heic'], [jpg, 'avif'], [profiled, 'heic']]) {
    const tagged = input === profiled
    const file = join(dir, `${tagged}.${format}`), out = join(dir, `clean-${tagged}.${format}`)
    if (!works('/usr/bin/sips', ['-s', 'format', format, input, '--out', file])) continue
    const { before, clean, rest } = await roundTrip(new Uint8Array(readFileSync(file)))
    assert.deepEqual(rest, [])
    writeFileSync(out, clean)
    const pixels = (f: string) => {
      run('/usr/bin/sips', ['-s', 'format', 'bmp', f, '--out', f + '.bmp'])
      const b = readFileSync(f + '.bmp')
      return b.subarray(b.readUInt32LE(10))
    }
    assert.ok(pixels(out).equals(pixels(file)))
    if (format === 'heic' && !tagged) assert.match(before.map(f => f.evidence).join(), /MARKER-MAKE/)
    assert.ok(!has(clean, 'MARKER'))
  }
})
