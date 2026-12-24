import type { Bytes, Finding, Severity } from './types.ts'

// Scan and clean share one walk per format, so whatever clean drops is what scan reports.

const latin = (b: Uint8Array) => new TextDecoder('latin1').decode(b)
const utf8 = (b: Uint8Array) => new TextDecoder().decode(b)
const starts = (b: Uint8Array, s: string, at = 0) => {
  if (at + s.length > b.length) return false
  for (let i = 0; i < s.length; i++) if (b[at + i] !== s.charCodeAt(i)) return false
  return true
}
const ascii = (s: string) => Uint8Array.from(s, c => c.charCodeAt(0))
const be16 = (b: Uint8Array, p: number) => (b[p] << 8) | b[p + 1]
const be32 = (b: Uint8Array, p: number) => ((b[p] << 24) | (b[p + 1] << 16) | (b[p + 2] << 8) | b[p + 3]) >>> 0
const le32 = (b: Uint8Array, p: number) => ((b[p + 3] << 24) | (b[p + 2] << 16) | (b[p + 1] << 8) | b[p]) >>> 0
const u32 = (n: number, little = false) => {
  const out = new Uint8Array(4)
  new DataView(out.buffer).setUint32(0, n, little)
  return out
}
const concat = (parts: Uint8Array[]): Bytes => {
  let n = 0
  for (const p of parts) n += p.length
  const out = new Uint8Array(n)
  n = 0
  for (const p of parts) { out.set(p, n); n += p.length }
  return out
}
const damaged = (what: string) => new Error(`This file looks damaged: ${what}.`)

const clip = (s: string) => {
  const t = s.slice(0, 2000).replace(/[\x00-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g, ' ').trim()
  return t.length > 300 ? t.slice(0, 299) + '…' : t
}
const finding = (id: string, kind: string, severity: Severity, title: string, evidence: string): Finding =>
  ({ id, kind, severity, title, evidence: clip(evidence) || '(present, but not readable)', fix: 'always' })

/** Makes ids unique, merges repeats and limits floods so a hostile file cannot produce millions of findings. */
function collector() {
  const list: Finding[] = []
  const counts = new Map<string, number>()
  const seen = new Set<string>()
  let more = 0
  const add = (f: Finding) => {
    const key = f.id + '\n' + f.evidence
    if (seen.has(key)) return
    const n = (counts.get(f.id) ?? 0) + 1
    if (n > 20) { more++; return }
    seen.add(key)
    counts.set(f.id, n)
    list.push(n > 1 ? { ...f, id: `${f.id}-${n}` } : f)
  }
  const done = () => {
    if (more) list.push(finding('more-hidden', 'metadata', 'high', 'More hidden items', `${more} more items like the ones above`))
    return list
  }
  return { add, done }
}
type Add = (f: Finding) => void

const size = (n: number) => `${n < 1024 ? (n / 1024).toFixed(2) : Math.round(n / 1024)} KB`

function trailing(add: Add, rest: Uint8Array) {
  if (!rest.length) return
  const blank = rest.every(c => c === 0)
  let video = false
  for (let i = rest.indexOf(0x66); i >= 0 && !video; i = rest.indexOf(0x66, i + 1)) video = starts(rest, 'ftyp', i)
  add(finding('trailing-data', 'trailing-data', blank ? 'low' : 'high', 'Data hidden after the end of the picture',
    `${size(rest.length)} of extra data` + (blank ? ' (blank padding)' : video ? ', which looks like a video clip' : ', which can be the original before cropping')))
}
const unknown = (add: Add, name: string) =>
  add(finding('extra-data', 'metadata', 'low', 'Other hidden data', `Unrecognised block "${name.replace(/[^\x20-\x7e]/g, '?')}"`))
const credentials = (add: Add) =>
  add(finding('c2pa', 'content-credentials', 'medium', 'A signed record of how this was made', 'Content credentials (C2PA): can name the apps, devices and people involved'))
const comment = (add: Add, text: string) =>
  add(finding('comment', 'comment', 'medium', 'A hidden note', text))

const AI = /Steps: \d+, Sampler:|"class_type"/
const aiPrompt = (id: string, text: string) => finding(id, 'ai-prompt', 'high', 'The AI prompt and settings used to make it', text)

// ---------- TIFF / EXIF ----------

const WIDTH = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8, 4]
type Entry = { type: number; count: number; data: Uint8Array }

function readIfds(b: Uint8Array) {
  const little = starts(b, 'II*\0')
  if (!little && !starts(b, 'MM\0*')) return null
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength)
  const n16 = (p: number) => view.getUint16(p, little)
  const n32 = (p: number) => view.getUint32(p, little)
  const visited = new Set<number>()
  const ifd = (off: number) => {
    if (off < 8 || off + 2 > b.length || visited.has(off) || visited.size >= 16) return null
    visited.add(off)
    const tags = new Map<number, Entry>()
    const count = Math.min(n16(off), 1000, Math.floor((b.length - off - 2) / 12))
    for (let i = 0; i < count; i++) {
      const p = off + 2 + i * 12
      const type = n16(p + 2), num = n32(p + 4)
      const len = (WIDTH[type] ?? 0) * num
      const at = len <= 4 ? p + 8 : n32(p + 8)
      const data = at + len <= b.length ? b.subarray(at, at + Math.min(len, 65536)) : b.subarray(0, 0)
      tags.set(n16(p), { type, count: num, data })
    }
    const end = off + 2 + n16(off) * 12
    return { tags, next: end + 4 <= b.length ? n32(end) : 0 }
  }
  const num = (e: Entry | undefined, i = 0): number => {
    if (!e) return NaN
    const w = WIDTH[e.type] ?? 0, p = e.data.byteOffset - b.byteOffset + i * w
    if (!w || (i + 1) * w > e.data.length) return NaN
    if (e.type === 3) return n16(p)
    if (e.type === 4 || e.type === 13) return n32(p)
    if (e.type === 5) return n32(p) / n32(p + 4)
    if (e.type === 10) return view.getInt32(p, little) / view.getInt32(p + 4, little)
    return e.data[i * w]
  }
  return { little, ifd, num, first: b.length >= 8 ? n32(4) : 0 }
}

export function readTiff(bytes: Uint8Array, idPrefix = ''): Finding[] {
  const out: Finding[] = []
  const add = (id: string, kind: string, severity: Severity, title: string, evidence: string) =>
    out.push(finding(idPrefix + id, kind, severity, title, evidence))
  const tiff = readIfds(bytes)
  const ifd0 = tiff?.ifd(tiff.first)
  if (!tiff || !ifd0) {
    add('exif-damaged', 'exif', 'medium', 'Hidden photo details', 'A damaged camera-details block')
    return out
  }
  const { ifd, num, little } = tiff
  const str = (e?: Entry) => e ? clip(utf8(e.data.subarray(0, 2000))) : ''
  const wide = (e?: Entry) => e ? clip(new TextDecoder('utf-16le').decode(e.data.subarray(0, 2000))) : ''
  const sub = (tag: number) => {
    const e = ifd0.tags.get(tag)
    return e ? ifd(num(e)) : null
  }
  const exif = sub(0x8769), gps = sub(0x8825)
  const used = new Set([0x112, 0x8769, 0x8825, 0xa005])
  const take = (tags: Map<number, Entry> | undefined, tag: number) => { used.add(tag); return tags?.get(tag) }
  const a = (tag: number) => take(ifd0.tags, tag)
  const x = (tag: number) => take(exif?.tags, tag)

  if (gps?.tags.size || ifd0.tags.has(0x8825)) {
    const degrees = (tag: number, ref: number, negative: string) => {
      const e = gps?.tags.get(tag)
      const v = num(e) + (num(e, 1) || 0) / 60 + (num(e, 2) || 0) / 3600
      return Number.isFinite(v) ? (str(gps?.tags.get(ref)).toUpperCase() === negative ? -v : v) : null
    }
    const lat = degrees(2, 1, 'S'), lon = degrees(4, 3, 'W')
    if (lat !== null && lon !== null) add('exif-gps', 'gps', 'high', 'Where it was taken', `${lat.toFixed(5)}, ${lon.toFixed(5)}`)
    else add('exif-gps', 'gps', 'medium', 'Location details', `Location fields are present ${str(gps?.tags.get(0x1d))}`)
  }
  const make = str(a(0x10f)), model = str(a(0x110)), host = str(a(0x13c))
  const device = [model.startsWith(make) ? '' : make, model].filter(Boolean).join(' ') || host
  if (device) add('exif-device', 'device', 'medium', 'Which device took it', device)
  const serials = ([
    ['Camera owner', x(0xa430)], ['Camera serial', x(0xa431)], ['Camera serial', a(0xc62f)],
    ['Lens serial', x(0xa435)], ['Photo ID', x(0xa420)],
  ] as const).map(([label, e]) => str(e) && `${label}: ${str(e)}`).filter(Boolean)
  if (serials.length) add('exif-serial', 'serial', 'high', 'Serial numbers and owner that identify you', serials.join(', '))
  const lens = [str(x(0xa433)), str(x(0xa434))].filter(Boolean).join(' ')
  if (lens) add('exif-lens', 'device', 'low', 'Which lens was used', lens)
  const date = str(x(0x9003)) || str(x(0x9004)) || str(a(0x132))
  if (date) add('exif-date', 'date', 'medium', 'When it was taken', `${date} ${str(x(0x9011))}`)
  const author = str(a(0x13b)) || wide(a(0x9c9d))
  if (author) add('exif-author', 'author', 'high', 'Who made it', author)
  if (str(a(0x8298))) add('exif-copyright', 'author', 'medium', 'Copyright owner', str(a(0x8298)))
  const description = [str(a(0x10e)), wide(a(0x9c9b)), wide(a(0x9c9f)), wide(a(0x9c9e))].filter(Boolean).join(' / ')
  if (description) add('exif-description', 'description', 'medium', 'A written description', description)
  const user = x(0x9286)
  let note = wide(a(0x9c9c))
  if (user && user.data.length > 8) {
    const body = user.data.subarray(8, 4008)
    note = clip(starts(user.data, 'UNICODE') ? new TextDecoder(little ? 'utf-16le' : 'utf-16be').decode(body) : utf8(body)) || note
  }
  if (note) out.push(AI.test(note) ? aiPrompt(idPrefix + 'exif-ai-prompt', note) : finding(idPrefix + 'exif-comment', 'comment', 'medium', 'A hidden note', note))
  if (str(a(0x131))) add('exif-software', 'software', 'low', 'Which app edited it', str(a(0x131)))
  if (x(0x927c)) add('exif-makernote', 'maker-data', 'medium', "Private data from the camera maker", `${size(x(0x927c)!.count)} of maker notes (can include serial numbers and faces)`)
  const xmp = a(0x2bc)
  if (xmp) out.push(...readXmp(utf8(xmp.data), idPrefix + 'exif-'))
  if (a(0x83bb)) add('exif-iptc', 'iptc', 'medium', 'Publishing details (IPTC)', 'Caption, credit or keyword fields')
  const thumb = ifd0.next ? ifd(ifd0.next) : null
  if (thumb?.tags.has(0x201) || thumb?.tags.has(0x111)) {
    add('exif-thumbnail', 'thumbnail', 'high', 'A small hidden copy of the picture', 'Embedded preview image; it can still show what was cropped or edited out')
  }
  let others = 0
  for (const tags of [ifd0.tags, exif?.tags]) for (const tag of tags?.keys() ?? []) if (!used.has(tag)) others++
  if (others) add('exif-other', 'exif', 'low', 'Other camera details', `${others} more settings (exposure, resolution and the like)`)
  return out
}

// ---------- XMP ----------

const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }

export function readXmp(xml: string, idPrefix = ''): Finding[] {
  xml = xml.slice(0, 1 << 20)
  const get = (name: string) => {
    let at = xml.indexOf(name + '="')
    let value = ''
    if (at >= 0) {
      at += name.length + 2
      const end = xml.indexOf('"', at)
      value = xml.slice(at, end < 0 ? at + 2000 : end)
    } else if ((at = xml.indexOf('<' + name)) >= 0) {
      const open = xml.indexOf('>', at)
      if (open >= 0 && xml[open - 1] !== '/') {
        const end = xml.indexOf('</' + name, open)
        value = xml.slice(open + 1, end < 0 ? open + 2000 : Math.min(end, open + 4000)).replace(/<[^<>]*>/g, ' ')
      }
    }
    return value.replace(/&(amp|lt|gt|quot|apos);/g, (_, e: string) => entities[e]).replace(/\s+/g, ' ').trim()
  }
  const out: Finding[] = []
  const field = (id: string, kind: string, severity: Severity, title: string, names: string[]) => {
    const values = [...new Set(names.map(get).filter(Boolean))]
    if (values.length) out.push(finding(idPrefix + 'xmp-' + id, kind, severity, title, values.join(', ')))
  }
  field('gps', 'gps', 'high', 'Where it was taken', ['exif:GPSLatitude', 'exif:GPSLongitude'])
  field('place', 'location', 'high', 'Named place', ['Iptc4xmpCore:Location', 'photoshop:City', 'photoshop:State', 'photoshop:Country'])
  field('creator', 'author', 'high', 'Who made it', ['dc:creator', 'tiff:Artist', 'Iptc4xmpCore:CreatorContactInfo'])
  field('rights', 'author', 'medium', 'Copyright owner', ['dc:rights', 'photoshop:Credit'])
  field('people', 'people', 'high', 'People tagged in the picture', ['mwg-rs:Name', 'MPReg:PersonDisplayName', 'Iptc4xmpExt:PersonInImage'])
  field('description', 'description', 'medium', 'A written description', ['dc:title', 'dc:description', 'dc:subject'])
  field('date', 'date', 'medium', 'When it was made', ['xmp:CreateDate', 'photoshop:DateCreated', 'exif:DateTimeOriginal'])
  field('software', 'software', 'low', 'Which app edited it', ['xmp:CreatorTool', 'stEvt:softwareAgent'])
  field('history', 'history', 'medium', 'Editing history', ['xmpMM:History', 'xmpMM:DerivedFrom'])
  field('ids', 'document-id', 'low', 'Tracking IDs for this file', ['xmpMM:OriginalDocumentID', 'xmpMM:DocumentID', 'xmpMM:InstanceID'])
  if (!out.length) out.push(finding(idPrefix + 'xmp', 'xmp', 'low', 'Hidden file details (XMP)', xml.replace(/<[^<>]*>/g, ' ').replace(/\s+/g, ' ')))
  return out
}

// ---------- orientation ----------

const orientationTiff = (o: number) =>
  Uint8Array.of(0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 1, 0x12, 0, 3, 0, 0, 0, 1, 0, o, 0, 0, 0, 0, 0, 0)

/** Reports an EXIF block (unless it is exactly the minimal one we write) and returns its rotation. */
function exifBlock(add: Add, tiff: Uint8Array): number {
  const parsed = readIfds(tiff)
  const ifd0 = parsed?.ifd(parsed.first)
  const o = parsed?.num(ifd0?.tags.get(0x112)) ?? 0
  const orientation = o >= 2 && o <= 8 && Number.isInteger(o) ? o : 0
  if (orientation && tiff.length === 26 && orientationTiff(orientation).every((c, i) => c === tiff[i])) return orientation
  const found = readTiff(tiff)
  found.forEach(add)
  if (!found.length) add(finding('exif-other', 'exif', 'low', 'Other camera details', 'A camera-details block'))
  return orientation
}

// ---------- ICC colour profiles ----------

/** Copies only the bytes a colour tag's type actually uses, so nothing can ride along; null if it makes no sense. */
function colourTag(d: Uint8Array): Uint8Array | null {
  const out = new Uint8Array(d.length)
  let end = 0
  const copy = (at: number, n: number) => {
    if (!(n >= 0 && at + n <= d.length)) return false
    out.set(d.subarray(at, at + n), at)
    end = Math.max(end, at + n)
    return true
  }
  const curve = (at: number) => {
    if (at + 12 > d.length) return 0
    if (starts(d, 'curv', at)) {
      const n = 12 + 2 * be32(d, at + 8)
      return copy(at, 4) && copy(at + 8, n - 8) ? n : 0
    }
    const values = starts(d, 'para', at) ? [1, 3, 4, 5, 7][be16(d, at + 8)] : 0
    return values && copy(at, 4) && copy(at + 8, 2) && copy(at + 12, 4 * values) ? 12 + 4 * values : 0
  }
  const inputs = d[8], outputs = d[9]
  let ok = false
  if (starts(d, 'XYZ ')) ok = copy(0, 4) && copy(8, 12)
  else if (starts(d, 'sf32')) ok = copy(0, 4) && copy(8, 36)
  else if (starts(d, 'cicp')) ok = copy(0, 4) && copy(8, 4)
  else if (starts(d, 'curv') || starts(d, 'para')) ok = curve(0) > 0
  else if (starts(d, 'mft1')) ok = copy(0, 4) && copy(8, 3) && copy(12, 36 + inputs * 256 + d[10] ** inputs * outputs + outputs * 256)
  else if (starts(d, 'mft2') && d.length >= 52) {
    ok = copy(0, 4) && copy(8, 3) && copy(12, 40 + 2 * (inputs * be16(d, 48) + d[10] ** inputs * outputs + outputs * be16(d, 50)))
  } else if ((starts(d, 'mAB ') || starts(d, 'mBA ')) && d.length >= 32 && inputs && inputs <= 15 && outputs && outputs <= 15) {
    const forward = starts(d, 'mAB ')
    const curves = (at: number, count: number) => {
      for (let i = 0; at && i < count; i++) {
        const n = at >= 32 ? curve(at) : 0
        if (!n) return false
        at += (n + 3) & ~3
      }
      return true
    }
    const matrix = be32(d, 16), clut = be32(d, 24)
    ok = copy(0, 4) && copy(8, 2) && copy(12, 20) && curves(be32(d, 12), forward ? outputs : inputs) &&
      curves(be32(d, 20), forward ? outputs : inputs) && curves(be32(d, 28), forward ? inputs : outputs) &&
      (!matrix || (matrix >= 32 && copy(matrix, 48)))
    if (ok && clut) {
      const precision = d[clut + 16]
      let points = outputs * precision
      for (let i = 0; i < inputs; i++) points *= d[clut + i]
      ok = clut >= 32 && (precision === 1 || precision === 2) && copy(clut, inputs) && copy(clut + 16, 1) && copy(clut + 20, points)
    }
  }
  return ok ? out.subarray(0, end) : null
}

const COLOUR_TAGS = ['rXYZ', 'gXYZ', 'bXYZ', 'wtpt', 'bkpt', 'rTRC', 'gTRC', 'bTRC', 'kTRC', 'chad', 'cicp', 'A2B0', 'A2B1', 'A2B2', 'B2A0', 'B2A1', 'B2A2', 'gamt']
// standard descriptive tags: dropped without comment, the profile's name is reported separately
const PLAIN_TAGS = ['desc', 'dscm', 'cprt', 'dmnd', 'dmdd', 'vued', 'view', 'lumi', 'meas', 'tech', 'targ', 'chrm']
const GENERIC_PROFILE = /^(sRGB|Display P3|Adobe ?RGB|Apple Wide Color Sharing Profile|Generic |c2$|uRGB|GIMP built-in sRGB|Dot Gain|Gray Gamma|icc$|ICC Profile$|Photoshop ICC profile$)/

const profileName = (add: Add, name: string) => {
  if (name && !GENERIC_PROFILE.test(name)) add(finding('icc-name', 'colour-profile', 'low', 'Screen or colour profile name', name))
}
const badProfile = (add: Add) =>
  add(finding('icc-unusual', 'colour-profile', 'medium', 'Unusual data in the colour profile', 'A colour profile that is not built the normal way'))

function profileText(d: Uint8Array): string {
  if (starts(d, 'desc') && d.length >= 12) return latin(d.subarray(12, 12 + Math.min(be32(d, 8), 300))).split('\0')[0]
  if (starts(d, 'mluc') && d.length >= 28) {
    const len = Math.min(be32(d, 20), 600), at = be32(d, 24)
    return new TextDecoder('utf-16be').decode(d.subarray(at, at + len)).split('\0')[0]
  }
  return starts(d, 'text') ? latin(d.subarray(8, 308)).split('\0')[0] : ''
}

/** Rebuilds a profile from its colour tags alone. null (and a finding) if it is not a sound profile. */
function cleanProfile(p: Uint8Array, add: Add): Bytes | null {
  const reject = () => { badProfile(add); return null }
  const count = p.length >= 132 ? be32(p, 128) : 0
  const table = 132 + 12 * count
  if (p.length < 132 || be32(p, 0) !== p.length || !starts(p, 'acsp', 36) || count > 200 || table > p.length) return reject()
  const oneOf = (at: number, list: string) => list.split(',').includes(latin(p.subarray(at, at + 4)))
  if (!oneOf(12, 'scnr,mntr,prtr,spac') || !oneOf(16, 'XYZ ,Lab ,Luv ,YCbr,Yxy ,RGB ,GRAY,HSV ,HLS ,CMYK,CMY ') || !oneOf(20, 'XYZ ,Lab ')) return reject()
  const tags = new Map<string, Uint8Array>()
  for (let i = 0; i < count; i++) {
    const at = 132 + 12 * i, offset = be32(p, at + 4), len = be32(p, at + 8)
    if (offset < table || offset + len > p.length) return reject()
    const name = latin(p.subarray(at, at + 4))
    if (!tags.has(name)) tags.set(name, p.subarray(offset, offset + len))
  }
  const description = tags.get('desc')
  if (description) profileName(add, profileText(description))
  for (const name of tags.keys()) if (!COLOUR_TAGS.includes(name) && !PLAIN_TAGS.includes(name)) unknown(add, `colour profile tag ${name}`)

  const v4 = p[8] >= 4
  // "icc" as description and copyright: both tags are mandatory
  const mluc = concat([ascii('mluc\0\0\0\0'), u32(1), u32(12), ascii('enUS'), u32(6), u32(28), ascii('\0i\0c\0c')])
  const desc = new Uint8Array(94)
  desc.set(concat([ascii('desc\0\0\0\0'), u32(4), ascii('icc')]))
  const entries: [string, Uint8Array][] = [['desc', v4 ? mluc : desc], ['cprt', v4 ? mluc : ascii('text\0\0\0\0icc\0')]]
  for (const name of COLOUR_TAGS) {
    const data = tags.get(name)
    if (!data) continue
    const trimmed = colourTag(data)
    if (!trimmed) return reject()
    entries.push([name, trimmed])
  }
  const blobs: Uint8Array[] = [], index: Uint8Array[] = []
  const placed: [Uint8Array, number][] = []
  let offset = 132 + 12 * entries.length
  for (const [name, data] of entries) {
    let at = placed.find(([d]) => d.length === data.length && d.every((c, i) => c === data[i]))?.[1]
    if (at === undefined) {
      at = offset
      placed.push([data, at])
      blobs.push(data, new Uint8Array(-data.length & 3))
      offset += (data.length + 3) & ~3
      // tags may overlap in a hostile profile; never let the rebuilt one balloon
      if (offset > p.length + 4096) return reject()
    }
    index.push(ascii(name), u32(at), u32(data.length))
  }
  const header = new Uint8Array(128)
  header.set(u32(offset))
  header.set(p.subarray(8, 10), 8)
  header.set(p.subarray(12, 24), 12)
  header.set([0x07, 0xd0, 0, 1, 0, 1], 24) // a fixed date: 2000-01-01
  header.set(ascii('acsp'), 36)
  header[47] = p[47] & 3
  header[67] = p[67] & 3
  header.set([0, 0, 0xf6, 0xd6, 0, 1, 0, 0, 0, 0, 0xd3, 0x2d], 68) // D50, as the spec requires
  return concat([header, u32(entries.length), ...index, ...blobs])
}

// ---------- JPEG ----------

function iptc(add: Add, b: Uint8Array) {
  const names: Record<number, [string, string, string]> = {
    25: ['keywords', 'description', 'Keywords'], 55: ['date', 'date', 'When it was made'], 80: ['author', 'author', 'Who made it'],
    90: ['city', 'location', 'Named place'], 101: ['country', 'location', 'Named place'], 116: ['copyright', 'author', 'Copyright owner'],
    120: ['caption', 'description', 'A written description'],
  }
  for (let i = b.indexOf(0x1c); i >= 0 && i + 5 <= b.length; i = b.indexOf(0x1c, i + 1)) {
    const n = names[b[i + 2]], len = be16(b, i + 3)
    if (b[i + 1] === 2 && n && len && i + 5 + len <= b.length) {
      add(finding('iptc-' + n[0], n[1], n[1] === 'author' || n[1] === 'location' ? 'high' : 'medium', n[2], utf8(b.subarray(i + 5, i + 5 + Math.min(len, 2000)))))
      i += 4 + len
    }
  }
  const s = latin(b)
  if (s.includes('8BIM\x04\x0c') || s.includes('8BIM\x04\x09')) {
    add(finding('photoshop-thumbnail', 'thumbnail', 'high', 'A small hidden copy of the picture', 'Preview image saved by a photo editor'))
  }
  add(finding('iptc', 'iptc', 'medium', 'Publishing and editor details (IPTC/Photoshop)', `${size(b.length)} block`))
}

const XMP_HEADER = 'http://ns.adobe.com/xap/1.0/\0'

function jpeg(b: Uint8Array, add: Add): Uint8Array[] {
  const parts: Uint8Array[] = [b.subarray(0, 2)]
  let pos = 2, scanned = false, orientation = 0, jfif = false, adobe = false, junk = 0, haveExif = false
  const icc: Uint8Array[] = []
  const segment = (marker: number, payload: Uint8Array) => {
    const len = payload.length + 2
    parts.push(Uint8Array.of(0xff, marker, len >> 8, len & 255), payload)
  }
  while (pos < b.length) {
    if (b[pos] !== 0xff) { junk++; pos++; continue }
    const marker = b[pos + 1]
    if (marker === 0xff) { pos++; continue }
    if (marker === undefined) break
    pos += 2
    if (marker === 0xd9) { trailing(add, b.subarray(pos)); break }
    if (marker === 0x00) { junk += 2; continue }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue
    const len = pos + 2 <= b.length ? be16(b, pos) : 0
    const cut = len < 2 || pos + len > b.length
    // A cut-off file still cleans once it has picture data; before that there is nothing to keep.
    if (cut && !scanned) throw damaged('it ends before the picture data')
    const p = b.subarray(pos + 2, cut ? b.length : pos + len)
    pos = cut ? b.length : pos + len
    const structural = marker === 0xdb || marker === 0xc4 || marker === 0xcc || marker === 0xdd || marker === 0xda || marker === 0xdc ||
      (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc8)
    if (structural) {
      if (cut) break
      segment(marker, p)
      if (marker === 0xda) {
        scanned = true
        let i = pos
        for (;;) {
          i = b.indexOf(0xff, i)
          if (i < 0) { i = b.length; break }
          const next = b[i + 1]
          if (next === 0 || (next >= 0xd0 && next <= 0xd7)) i += 2
          else if (next === 0xff) i++
          else break
        }
        parts.push(b.subarray(pos, i))
        pos = i
      }
    } else if (marker === 0xfe) comment(add, utf8(p.subarray(0, 2000)))
    else if (marker === 0xe0 && starts(p, 'JFIF\0') && p.length >= 14 && !jfif) {
      jfif = true
      const header = p.slice(0, 14)
      if (header[12] || header[13]) add(finding('jfif-thumbnail', 'thumbnail', 'high', 'A small hidden copy of the picture', 'Preview image in the file header'))
      else if (p.length > 14) unknown(add, 'extra header data')
      header[12] = header[13] = 0
      segment(marker, header)
    } else if (marker === 0xee && starts(p, 'Adobe') && p.length >= 12 && !adobe) {
      adobe = true
      if (p.length > 12) unknown(add, 'extra Adobe data')
      segment(marker, p.subarray(0, 12))
    } else if (marker === 0xe2 && starts(p, 'ICC_PROFILE\0')) icc.push(p)
    else if (marker === 0xe1 && starts(p, 'Exif\0')) {
      const o = exifBlock(add, p.subarray(6))
      if (!haveExif) orientation = o
      else if (p.length === 32) unknown(add, 'repeated camera block')
      haveExif = true
    } else if (marker === 0xe1 && starts(p, XMP_HEADER)) readXmp(utf8(p.subarray(XMP_HEADER.length))).forEach(add)
    else if (marker === 0xe1 && starts(p, 'http://ns.adobe.com/xmp/extension/\0')) readXmp(utf8(p.subarray(75))).forEach(add)
    else if (marker === 0xed) iptc(add, p)
    else if (marker === 0xeb) credentials(add)
    else if (marker === 0xe2 && starts(p, 'MPF\0')) add(finding('mpf', 'extra-pictures', 'high', 'Extra pictures tucked inside', 'This file lists additional images (previews, depth or second shots)'))
    else if (marker === 0xe0 && starts(p, 'JFXX\0')) add(finding('jfif-thumbnail', 'thumbnail', 'high', 'A small hidden copy of the picture', 'Preview image in the file header'))
    else unknown(add, marker >= 0xe0 && marker <= 0xef ? `APP${marker - 0xe0} ${latin(p.subarray(0, 20)).split('\0')[0]}` : `marker ${marker.toString(16)}`)
  }
  if (!scanned) throw damaged('it has no picture data')
  if (junk) unknown(add, `${junk} stray bytes`)
  parts.push(Uint8Array.of(0xff, 0xd9))
  const front: Uint8Array[] = []
  const head = (marker: number, payload: Uint8Array) =>
    front.push(Uint8Array.of(0xff, marker, (payload.length + 2) >> 8, (payload.length + 2) & 255), payload)
  if (orientation) head(0xe1, concat([ascii('Exif\0\0'), orientationTiff(orientation)]))
  if (icc.length) {
    const ordered: Uint8Array[] = []
    for (const p of icc) if (p[13] === icc.length && p[12] >= 1 && p[12] <= icc.length) ordered[p[12] - 1] = p.subarray(14)
    // every number 1..n exactly once, or the numbering is broken
    const whole = Object.keys(ordered).length === icc.length
    const profile = whole ? cleanProfile(concat(ordered), add) : (badProfile(add), null)
    for (let i = 0, n = profile ? Math.ceil(profile.length / 65519) : 0; i < n && n < 256; i++) {
      head(0xe2, concat([ascii('ICC_PROFILE\0'), Uint8Array.of(i + 1, n), profile!.subarray(i * 65519, (i + 1) * 65519)]))
    }
  }
  // after SOI, or after JFIF which must come first
  return [...parts.slice(0, jfif && parts[1]?.[1] === 0xe0 ? 3 : 1), ...front, ...parts.slice(jfif && parts[1]?.[1] === 0xe0 ? 3 : 1)]
}

// ---------- PNG ----------

const crcTable = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1
  return n >>> 0
})
const crc32 = (b: Uint8Array) => {
  let c = 0xffffffff
  for (let i = 0; i < b.length; i++) c = crcTable[(c ^ b[i]) & 255] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
const pngChunk = (type: string, data: Uint8Array) => {
  const body = concat([ascii(type), data])
  return concat([u32(data.length), body, u32(crc32(body))])
}

// kept chunk -> the most bytes it can legitimately hold
const PNG_KEEP: Record<string, number> = {
  IHDR: 13, PLTE: 768, tRNS: 256, IDAT: Infinity, IEND: 0, gAMA: 4, cHRM: 32, sRGB: 1, sBIT: 4, bKGD: 6,
  pHYs: 9, cICP: 4, mDCV: 24, cLLI: 8, acTL: 8, fcTL: 26, fdAT: Infinity,
}

async function inflate(data: Uint8Array, max = 1 << 20): Promise<Uint8Array> {
  const reader = new Blob([data.slice()]).stream().pipeThrough(new DecompressionStream('deflate')).getReader()
  const parts: Uint8Array[] = []
  let n = 0
  try {
    while (n < max) {
      const { done, value } = await reader.read()
      if (done) break
      parts.push(value)
      n += value.length
    }
  } catch { /* damaged or cut-off stream: report what was readable */ }
  reader.cancel().catch(() => {})
  return concat(parts).subarray(0, max)
}

const deflate = async (data: Bytes) =>
  new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(new CompressionStream('deflate'))).arrayBuffer())

const PNG_KEYS: Record<string, [string, Severity, string]> = {
  author: ['author', 'high', 'Who made it'], artist: ['author', 'high', 'Who made it'], copyright: ['author', 'medium', 'Copyright owner'],
  title: ['description', 'medium', 'A written description'], description: ['description', 'medium', 'A written description'],
  comment: ['comment', 'medium', 'A hidden note'], software: ['software', 'low', 'Which app edited it'],
  'creation time': ['date', 'medium', 'When it was made'], source: ['device', 'medium', 'Which device took it'],
}

function pngText(add: Add, key: string, text: string) {
  const lower = key.toLowerCase()
  if (key === 'XML:com.adobe.xmp') return readXmp(text).forEach(add)
  if (['parameters', 'prompt', 'workflow', 'dream', 'sd-metadata', 'invokeai_metadata'].includes(lower) || AI.test(text.slice(0, 2000))) {
    return add(aiPrompt('ai-prompt', `${key}: ${text.slice(0, 1000)}`))
  }
  if (lower.startsWith('raw profile type')) {
    // ImageMagick stores EXIF/IPTC as hex text
    const hex = text.replace(/^\s*\S+\s+\d+\s/, '').replace(/\s+/g, '')
    const raw = Uint8Array.from({ length: Math.min(hex.length >> 1, 1 << 19) }, (_, i) => parseInt(hex.substr(i * 2, 2), 16))
    const at = starts(raw, 'Exif\0') ? 6 : 0
    if (starts(raw, 'II*\0', at) || starts(raw, 'MM\0*', at)) readTiff(raw.subarray(at)).forEach(add)
  }
  const [kind, severity, title] = Object.hasOwn(PNG_KEYS, lower) ? PNG_KEYS[lower] : ['metadata', 'medium' as const, 'Hidden text in the file']
  add(finding('png-text', kind, severity, title, `${key}: ${text.slice(0, 1000)}`))
}

async function png(b: Uint8Array, add: Add): Promise<Uint8Array[]> {
  const parts: Uint8Array[] = [b.subarray(0, 8)]
  let pos = 8, orientation = 0, inflated = 0, idatAt = 0, ended = false, haveExif = false, haveIcc = false
  while (!ended) {
    if (pos + 12 > b.length) throw damaged('the picture is cut off')
    const len = be32(b, pos)
    if (len > b.length - pos - 12) throw damaged('a section is longer than the file')
    const type = latin(b.subarray(pos + 4, pos + 8))
    const data = b.subarray(pos + 8, pos + 8 + len)
    const whole = b.subarray(pos, pos + 12 + len)
    pos += 12 + len
    if (type === 'CgBI') throw new Error('This is an Apple-only PNG variant that cannot be cleaned safely.')
    if (Object.hasOwn(PNG_KEEP, type)) {
      if (type === 'IEND') {
        ended = true
        if (len) unknown(add, 'data in end marker')
        parts.push(pngChunk('IEND', new Uint8Array(0)))
      } else if (len > PNG_KEEP[type]) unknown(add, `oversized ${type}`)
      else {
        if (type === 'IDAT') idatAt ||= parts.length
        parts.push(whole)
      }
    } else if (type === 'iCCP' && !haveIcc) {
      haveIcc = true
      const nul = data.indexOf(0)
      if (nul < 0 || nul > 79 || data[nul + 1] !== 0) badProfile(add)
      else {
        profileName(add, latin(data.subarray(0, nul)))
        const profile = cleanProfile(await inflate(data.subarray(nul + 2), 1 << 24), add)
        if (profile) parts.push(pngChunk('iCCP', concat([ascii('icc\0\0'), await deflate(profile)])))
      }
    } else if (type === 'tEXt' || type === 'zTXt' || type === 'iTXt') {
      const nul = data.indexOf(0)
      const key = latin(data.subarray(0, nul < 0 || nul > 79 ? 79 : nul))
      let body = nul < 0 ? data.subarray(0, 0) : data.subarray(nul + 1)
      let packed = false
      if (type === 'zTXt') { packed = true; body = body.subarray(1) }
      if (type === 'iTXt') {
        packed = body[0] === 1
        const lang = body.indexOf(0, 2), translated = lang < 0 ? -1 : body.indexOf(0, lang + 1)
        body = translated < 0 ? body.subarray(0, 0) : body.subarray(translated + 1)
      }
      // bounded work even if a file carries thousands of compressed chunks
      if (packed) body = ++inflated <= 32 ? await inflate(body) : body.subarray(0, 0)
      const text = body.subarray(0, 1 << 20)
      pngText(add, key, type === 'iTXt' ? utf8(text) : latin(text))
    } else if (type === 'eXIf') {
      const o = exifBlock(add, data)
      if (!haveExif) orientation = o
      else if (len === 26) unknown(add, 'repeated camera block')
      haveExif = true
    } else if (type === 'tIME' && len === 7) {
      const two = (i: number) => String(data[i]).padStart(2, '0')
      add(finding('png-time', 'date', 'medium', 'When it was last changed', `${be16(data, 0)}-${two(2)}-${two(3)} ${two(4)}:${two(5)}:${two(6)}`))
    } else if (type === 'caBX') credentials(add)
    else unknown(add, type)
  }
  trailing(add, b.subarray(pos))
  if (!idatAt) throw damaged('it has no picture data')
  if (orientation) parts.splice(idatAt, 0, pngChunk('eXIf', orientationTiff(orientation)))
  return parts
}

// ---------- WebP ----------

const riffChunk = (type: string, data: Uint8Array) =>
  concat([ascii(type), u32(data.length, true), data, new Uint8Array(data.length & 1)])

function riffChunks(b: Uint8Array, pos: number, each: (type: string, data: Uint8Array) => void) {
  while (pos < b.length) {
    if (pos + 8 > b.length) throw damaged('a section is cut off')
    const len = le32(b, pos + 4)
    if (len > b.length - pos - 8) throw damaged('a section is longer than the file')
    each(latin(b.subarray(pos, pos + 4)), b.subarray(pos + 8, pos + 8 + len))
    pos += 8 + len + (len & 1)
  }
}

function webp(b: Uint8Array, add: Add): Uint8Array[] {
  const end = 8 + le32(b, 4)
  if (end > b.length || end < 12) throw damaged('the picture is cut off')
  const parts: Uint8Array[] = []
  let vp8x: Uint8Array | undefined, orientation = 0, icc = false, image = false, haveExif = false, haveIcc = false
  riffChunks(b.subarray(0, end), 12, (type, data) => {
    if (type === 'VP8X' && !vp8x && data.length >= 10) {
      vp8x = new Uint8Array(10)
      vp8x[0] = data[0] & 0x12
      vp8x.set(data.subarray(4, 10), 4)
      if (data.length > 10) unknown(add, 'extra header data')
    } else if (type === 'VP8 ' || type === 'VP8L' || type === 'ALPH') {
      image ||= type !== 'ALPH'
      parts.push(riffChunk(type, data))
    } else if (type === 'ICCP' && !haveIcc) {
      haveIcc = true
      const profile = cleanProfile(data, add)
      if (profile) { icc = true; parts.push(riffChunk(type, profile)) }
    }
    else if (type === 'ANIM' && data.length === 6) parts.push(riffChunk(type, data))
    else if (type === 'ANMF' && data.length >= 16) {
      const frame = [data.subarray(0, 16)]
      riffChunks(data, 16, (t, d) => {
        if (t === 'VP8 ' || t === 'VP8L' || t === 'ALPH') { image ||= t !== 'ALPH'; frame.push(riffChunk(t, d)) }
        else unknown(add, t)
      })
      parts.push(riffChunk(type, concat(frame)))
    } else if (type === 'EXIF') {
      const o = exifBlock(add, starts(data, 'Exif\0') ? data.subarray(6) : data)
      if (!haveExif) orientation = o
      else if (data.length === 26) unknown(add, 'repeated camera block')
      haveExif = true
    } else if (type === 'XMP ') readXmp(utf8(data.subarray(0, 1 << 20))).forEach(add)
    else if (type === 'C2PA') credentials(add)
    else unknown(add, type)
  })
  trailing(add, b.subarray(end + (end & 1 && b[end] === 0 ? 1 : 0)))
  if (!image) throw damaged('it has no picture data')
  if (vp8x) {
    if (icc) vp8x[0] |= 0x20
    if (orientation) { vp8x[0] |= 0x08; parts.push(riffChunk('EXIF', orientationTiff(orientation))) }
    parts.unshift(riffChunk('VP8X', vp8x))
  }
  let total = 4
  for (const p of parts) total += p.length
  return [ascii('RIFF'), u32(total, true), ascii('WEBP'), ...parts]
}

// ---------- GIF ----------

function gif(b: Uint8Array, add: Add): Uint8Array[] {
  const table = (flags: number) => flags & 0x80 ? 3 << ((flags & 7) + 1) : 0
  let pos = 13 + table(b[10]), images = 0
  if (pos > b.length) throw damaged('the picture is cut off')
  const parts: Uint8Array[] = [b.subarray(0, pos)]
  const skipBlocks = (p: number) => {
    for (;;) {
      if (p >= b.length) throw damaged('the picture is cut off')
      const n = b[p]
      p += n + 1
      if (!n) return p
    }
  }
  // text carried in sub-blocks, without the length bytes
  const blockText = (p: number) => {
    const out: Uint8Array[] = []
    for (let n = 0; b[p] && n < 2000; p += b[p] + 1) { out.push(b.subarray(p + 1, p + 1 + b[p])); n += b[p] }
    return utf8(concat(out))
  }
  while (pos < b.length) {
    const start = pos, kind = b[pos]
    if (kind === 0x3b) { trailing(add, b.subarray(pos + 1)); break }
    if (kind === 0x2c) {
      if (pos + 10 > b.length) throw damaged('the picture is cut off')
      pos = skipBlocks(pos + 11 + table(b[pos + 9]))
      parts.push(b.subarray(start, pos))
      images++
    } else if (kind === 0x21) {
      const label = b[pos + 1]
      pos = skipBlocks(pos + 2)
      if (label === 0xf9 && b[start + 2] === 4) {
        parts.push(b.subarray(start, start + 7), Uint8Array.of(0))
        if (pos - start > 8) unknown(add, 'extra frame data')
      } else if (label === 0xfe) comment(add, blockText(start + 2))
      else if (label === 0x01) comment(add, blockText(start + 15))
      else if (label === 0xff && b[start + 2] === 11) {
        const app = latin(b.subarray(start + 3, start + 14))
        if ((app === 'NETSCAPE2.0' || app === 'ANIMEXTS1.0') && b[start + 14] === 3 && b[start + 15] === 1) {
          parts.push(b.subarray(start, start + 18), Uint8Array.of(0))
          if (pos - start > 19) unknown(add, 'extra loop data')
        } else if (app === 'XMP DataXMP') readXmp(utf8(b.subarray(start + 14, Math.min(pos, start + 14 + (1 << 20))))).forEach(add)
        else unknown(add, app)
      } else unknown(add, `extension ${label}`)
    } else {
      if (!images) throw damaged('unrecognised content')
      trailing(add, b.subarray(pos))
      break
    }
  }
  if (!images) throw damaged('it has no picture data')
  parts.push(Uint8Array.of(0x3b))
  return parts
}

// ---------- entry points ----------

async function walk(bytes: Bytes) {
  const { add, done } = collector()
  let parts: Uint8Array[]
  if (starts(bytes, '\xff\xd8\xff')) parts = jpeg(bytes, add)
  else if (starts(bytes, '\x89PNG\r\n\x1a\n')) parts = await png(bytes, add)
  else if (starts(bytes, 'RIFF') && starts(bytes, 'WEBP', 8)) parts = webp(bytes, add)
  else if (starts(bytes, 'GIF87a') || starts(bytes, 'GIF89a')) parts = gif(bytes, add)
  else throw new Error('This is not a JPEG, PNG, WebP or GIF picture.')
  return { findings: done(), parts }
}

export const scanImage = async (bytes: Bytes): Promise<Finding[]> => (await walk(bytes)).findings
export const cleanImage = async (bytes: Bytes): Promise<Bytes> => concat((await walk(bytes)).parts)

/** The colour-only rebuild of an ICC profile (null if it is not a sound one), for other containers. */
export function rebuildIcc(profile: Uint8Array): { profile: Bytes | null; findings: Finding[] } {
  const { add, done } = collector()
  return { profile: cleanProfile(profile, add), findings: done() }
}
