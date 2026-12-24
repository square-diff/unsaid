// ISO base media files (HEIC, AVIF, MP4, MOV, M4A). Cleaning is in place: payloads are zeroed and
// boxes renamed to 'free', so the length and every stco/co64/iloc offset stay valid.
import type { Bytes, Finding, Severity } from './types.ts'
import { readTiff, readXmp, rebuildIcc } from './image.ts'

type Box = { type: string; at: number; body: number; end: number }
type Range = [number, number]

const words = (s: string) => new Set(s.split(','))
const TOP = words('ftyp,styp,moov,moof,mdat,mfra,sidx,ssix,pdin,meta')
const CRITICAL = words('ftyp,moov,moof,mdat,meta')
const FIRST = words('ftyp,moov,mdat,wide,free,skip,pnot')
const PADDING = words('free,skip,wide')
// Containers are whitelisted: anything not listed here is treated as hidden baggage.
const KEEP: Record<string, Set<string>> = {
  moov: words('mvhd,trak,mvex,iods,pssh,ctab'),
  trak: words('tkhd,tref,edts,mdia,tapt,load,clip,matt,trgr'),
  mdia: words('mdhd,hdlr,minf,elng'),
  minf: words('vmhd,smhd,hmhd,nmhd,sthd,gmhd,hdlr,dinf,stbl'),
  stbl: words('stsd,stts,ctts,cslg,stsc,stsz,stz2,stco,co64,stss,stps,stsh,padb,stdp,sdtp,sbgp,sgpd,subs,saiz,saio,senc'),
  mvex: words('mehd,trex,leva'),
  moof: words('mfhd,traf,pssh'),
  traf: words('tfhd,tfdt,trun,sbgp,sgpd,subs,saiz,saio,senc'),
  iprp: words('ipco,ipma'),
  heif: words('hdlr,pitm,iinf,iloc,iref,iprp,idat,dinf,grpl,ipro'),
}
// What may sit inside a sample description. Generous on purpose: losing a codec setting breaks playback.
const CODEC = new Set(('avcC,avcE,hvcC,hvcE,lhvC,av1C,vpcC,vvcC,dvcC,dvvC,dvwC,mvcC,esds,dac3,dec3,dac4,dOps,dfLa,alac,chan,wave,SA3D,sinf,pasp,clap,' +
  'btrt,fiel,gama,colr,mdcv,clli,SmDm,CoLL,st3d,sv3d,vexu,hfov,cbmp,glbl,d263,damr,dvc1,ddts,udts,dmlp,dmix,jp2h,ACLR,APRG,ARES,aclr,mjqt,mjht,SMI ,strf,' +
  'ccst,auxi,amve,srat,chnl,iacb,mhaC,mhaP,apvC,av3c,evcC').split(','))
const IMAGE_ITEMS = words('hvc1,hvc2,hvt1,lhv1,av01,avc1,vvc1,evc1,jpeg,j2k1,unci,grid,iovl,iden,tmap')
const META_ITEMS = words('Exif,mime,uri ,c2pa,jumb')
const STANDARD_HANDLER = /^(|VideoHandler|SoundHandler|SubtitleHandler|DataHandler|PictureHandler|Core Media (Video|Audio|Data Handler|Metadata|Time Code|Text)|TimeCodeHandler|TextHandler|Apple (Video|Sound|Text|Alias Data) (Media )?Handler)$/i
const UUID_XMP = 'be7acfcb97a942e89c71999491e3afac'
const UUID_C2PA = 'd8fec3d61b0e483c92975828877ec481'

const utf8 = new TextDecoder()
const latin1 = new TextDecoder('latin1')
const corrupt = (why: string): never => { throw new Error(`This file is damaged or unusual (${why}), so it can't be checked safely.`) }
const tidy = (s: string) => {
  const t = s.slice(0, 2000).replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]+/g, ' ').trim()
  return t.length > 300 ? t.slice(0, 299) + '…' : t
}

function run(src: Bytes, out: Bytes | null): Finding[] {
  const len = src.length
  const found: Finding[] = []
  const seen = new Set<string>()
  let boxCount = 0
  // Hostile tables can point at the same big range again and again; this keeps the total work linear.
  let budget = 4 * len + 1e6

  function add(kind: string, severity: Severity, title: string, evidence: string, fix: Finding['fix'] = 'always') {
    evidence = tidy(evidence)
    const key = `${fix}|${title}|${evidence}`
    if (seen.has(key)) return
    seen.add(key)
    found.push({ id: `bmff-${found.length}-${kind}`, kind, severity, title, evidence, fix })
  }
  const hidden = (what: string) => add('hidden-data', 'low', 'Hidden extra information', what)
  const manual = (what: string) => add('hidden-data', 'medium', 'Hidden information we could not remove', what, 'manual')
  function merge(fs: Finding[]) {
    for (const f of fs) add(f.kind, f.severity, f.title, f.evidence)
  }

  const u = (p: number, n: number, end = len): number => {
    if (p < 0 || p + n > end) corrupt('a section is cut short')
    let v = 0
    for (let i = 0; i < n; i++) v = v * 256 + src[p + i]
    return v
  }
  const str = (a: number, b: number) => latin1.decode(src.subarray(a, b))
  const text = (a: number, b: number) => utf8.decode(src.subarray(a, Math.min(b, a + 4096)))
  const cstrEnd = (p: number, end: number) => { const i = src.subarray(p, end).indexOf(0); return i < 0 ? end : p + i }

  function nonzero(a: number, b: number) {
    let i = a
    while (i < b && src[i] === 0) i++
    if ((budget -= i - a) < 0) corrupt('it refers to the same data too many times')
    return i < b
  }
  function zero(a: number, b: number) {
    if (!out) return
    if ((budget -= (b - a) / 64) < 0) corrupt('it refers to the same data too many times')
    out.fill(0, a, b)
  }
  const rename = (box: Box) => out?.set([0x66, 0x72, 0x65, 0x65], box.at + 4)

  function header(p: number, end: number): Box | null {
    if (end - p < 8) return null
    let size = u(p, 4)
    const type = str(p + 4, p + 8)
    let body = p + 8
    if (size === 1) {
      if (end - p < 16) return null
      size = u(p + 8, 8)
      body = p + 16
    } else if (size === 0) size = end - p
    return size < body - p || size > end - p ? null : { type, at: p, body, end: p + size }
  }
  function children(start: number, end: number): Box[] {
    const list: Box[] = []
    for (let p = start; p < end;) {
      const b = header(p, end)
      if (!b) {
        // QuickTime ends some lists with four zero bytes.
        if (end - p < 8 && !nonzero(p, end)) break
        corrupt('a section has an impossible size')
      }
      if (++boxCount > 1e6) corrupt('too many sections')
      list.push(b!)
      p = b!.end
    }
    return list
  }
  const find = (list: Box[], type: string) => list.find(b => b.type === type)

  // ---- describing things that are about to be blanked ----

  function gps(s: string) {
    const m = /([+-]\d+(?:\.\d+)?)([+-]\d+(?:\.\d+)?)/.exec(s)
    return m ? `${Number(m[1])}, ${Number(m[2])}` : s
  }
  function tag(key: string, value: string) {
    const k = key.toLowerCase()
    if (!tidy(value)) return
    if (/location|©xyz/.test(k) && !/accuracy|role|note|name|body/.test(k)) add('gps', 'high', 'Where it was filmed', gps(value))
    else if (/(\.|^|©)(make|mak|model|mod)\b|manufacturer|serial/.test(k)) add('device', 'medium', 'Which device filmed it', value)
    else if (/software|©swr|©too|encoder|version/.test(k)) add('software', 'low', 'Software used', value)
    else if (/date|©day/.test(k)) add('time', 'medium', 'When it was filmed', value)
    else if (/identifier|uuid/.test(k)) add('id', 'medium', 'A unique ID that can link your files together', value)
    else if (/author|artist|©art|aart|owner|©aut|©dir|©prd|©wrt/.test(k)) add('person', 'medium', 'A person’s name', value)
    else add('note', 'low', 'Hidden note or label', `${key}: ${value}`)
  }
  function generic(what: string, a: number, b: number) {
    if (nonzero(a, b)) hidden(`${what} (${b - a} bytes) ${text(a, a + 200).replace(/[^\x20-\x7e]+/g, ' ')}`)
  }
  function xmp(a: number, b: number) {
    if (!nonzero(a, b)) return
    const before = found.length
    try { merge(readXmp(utf8.decode(src.subarray(a, Math.min(b, a + 4e6))), 'bmff-xmp')) } catch { /* generic below */ }
    if (found.length === before) add('metadata', 'low', 'Hidden editing information (XMP)', text(a, a + 300))
  }
  function uuidBox(b: Box) {
    const id = Array.from(src.subarray(b.body, Math.min(b.body + 16, b.end)), x => x.toString(16).padStart(2, '0')).join('')
    const a = Math.min(b.body + 16, b.end)
    if (!nonzero(b.body, b.end)) return
    if (id === UUID_XMP) xmp(a, b.end)
    else if (id === UUID_C2PA) add('provenance', 'medium', 'A record of how this file was made (Content Credentials)', `${b.end - a} bytes of C2PA data`)
    else generic('Private data from a device or app', a, b.end)
  }
  function ilst(box: Box, keys: string[]) {
    for (const item of children(box.body, box.end)) {
      const index = u(item.at + 4, 4)
      let key = keys[index - 1] ?? item.type
      let shown = false
      for (const d of children(item.body, item.end)) {
        if (d.type === 'name') key = str(d.body + 4, Math.min(d.end, d.body + 200))
        if (d.type !== 'data' || d.end - d.body < 8) continue
        const kind = u(d.body, 4) & 0xffffff
        const a = d.body + 8
        if (!nonzero(a, d.end)) continue
        shown = true
        if (item.type === 'covr') add('cover-art', 'low', 'An embedded cover picture', `${d.end - a} bytes`)
        else if (kind === 1) tag(key, text(a, d.end))
        else if (kind === 2) tag(key, new TextDecoder('utf-16be').decode(src.subarray(a, Math.min(d.end, a + 2000))))
        else hidden(`${key} (${d.end - a} bytes)`)
      }
      if (!shown) generic(key, item.body, item.end)
    }
  }
  const metaBody = (b: Box) => (b.end - b.body >= 8 && str(b.body + 4, b.body + 8) === 'hdlr' ? b.body : b.body + 4)
  function metaBox(box: Box) {
    const list = children(Math.min(metaBody(box), box.end), box.end)
    const keys: string[] = []
    const k = find(list, 'keys')
    if (k) {
      const n = u(k.body + 4, 4, k.end)
      for (let i = 0, p = k.body + 8; i < n; i++) {
        const size = u(p, 4, k.end)
        if (size < 8 || p + size > k.end) corrupt('a list of labels is broken')
        keys.push(str(p + 8, Math.min(p + size, p + 208)))
        p += size
      }
    }
    for (const c of list) {
      if (c.type === 'ilst') ilst(c, keys)
      else if (c.type !== 'hdlr' && c.type !== 'keys') describe(c)
    }
  }
  function userData(c: Box) {
    if (c.type === 'loci') {
      if (!nonzero(c.body, c.end)) return
      let p = cstrEnd(c.body + 6, c.end) + 2
      const fixed = () => { const v = u(p, 4, c.end); p += 4; return Math.round((v > 0x7fffffff ? v - 2 ** 32 : v) / 65536 * 1e5) / 1e5 }
      const lon = fixed(), lat = fixed()
      add('gps', 'high', 'Where it was filmed', `${lat}, ${lon}`)
      const name = text(c.body + 6, cstrEnd(c.body + 6, c.end))
      if (tidy(name)) add('note', 'medium', 'Name of the place', name)
    } else if (c.type[0] === '©' && c.end - c.body >= 4 && u(c.body, 2) <= c.end - c.body - 4) {
      tag(c.type, text(c.body + 4, c.body + 4 + u(c.body, 2)))
    } else if (/^(titl|auth|dscp|cprt|perf|gnre|albm)$/.test(c.type)) {
      tag(c.type === 'auth' ? 'author' : c.type, text(c.body + 6, c.end))
    } else describe(c)
  }
  // Every non-zero box handed to this produces at least one finding, since it is about to be blanked.
  function describe(box: Box, depth = 0) {
    if (!nonzero(box.body, box.end)) return
    const before = seen.size
    let broken = false
    try {
      if (depth > 4) broken = true
      else if (box.type === 'udta') for (const c of children(box.body, box.end)) c.type === 'meta' || c.type === 'udta' ? describe(c, depth + 1) : userData(c)
      else if (box.type === 'meta') metaBox(box)
      else if (box.type === 'uuid') uuidBox(box)
      else if (box.type === 'XMP_' || box.type === 'xml ') xmp(box.body, box.end)
      else if (box.type === 'prft') add('time', 'medium', 'When it was filmed', 'A clock time stored for streaming')
      else if (PADDING.has(box.type)) add('hidden-data', 'low', 'Leftover data in unused space', text(box.body, box.body + 300).replace(/[^\x20-\x7e]+/g, ' '))
    } catch { broken = true }
    if (broken || seen.size === before) generic(`“${box.type}” section`, box.body, box.end)
  }
  function drop(box: Box) {
    describe(box)
    zero(box.body, box.end)
    rename(box)
  }
  function sweep(list: Box[], keep: Set<string>): Box[] {
    return list.filter(b => {
      if (keep.has(b.type)) return true
      drop(b)
      return false
    })
  }
  const inside = (box: Box, name = box.type) => sweep(children(box.body, box.end), KEEP[name])

  // ---- fields inside boxes that have to stay ----

  function times(b: Box) {
    const n = u(b.body, 1, b.end) === 1 ? 8 : 4
    for (const p of [b.body + 4, b.body + 4 + n]) {
      const t = u(p, n, b.end)
      if (!t) continue
      const date = new Date((t - 2082844800) * 1000)
      add('time', 'medium', 'When it was filmed', isNaN(+date) ? `time code ${t}` : date.toISOString().replace('T', ' ').slice(0, 19) + ' UTC')
      zero(p, p + n)
    }
  }
  function handler(b: Box) {
    let a = b.body + 24
    if (a >= b.end) return
    if (src[a] === b.end - a - 1) a++
    const name = text(a, cstrEnd(a, b.end))
    if (STANDARD_HANDLER.test(tidy(name)) && !nonzero(cstrEnd(a, b.end), b.end)) return
    if (!nonzero(b.body + 24, b.end)) return
    add('software', 'low', 'Software or device label', text(a, b.end))
    zero(b.body + 24, b.end)
  }
  function dataRefs(dinf: Box) {
    const dref = find(children(dinf.body, dinf.end), 'dref')
    if (!dref) return
    for (const e of children(dref.body + 8, dref.end)) {
      if (e.end - e.body < 4 || !(u(e.body, 4) & 1)) unsure = true
      // Self-contained entries need no name or path.
      if (e.end - e.body > 4 && u(e.body, 4) & 1 && nonzero(e.body + 4, e.end)) {
        add('path', 'medium', 'A file name or folder from your computer', text(e.body + 4, e.end))
        zero(e.body + 4, e.end)
      }
    }
  }
  // Rebuilds an embedded ICC profile from its colour tags, inside the same bytes.
  function colourProfile(box: Box) {
    if (box.end - box.body < 4 || !/^(prof|rICC)$/.test(str(box.body, box.body + 4))) return
    const a = box.body + 4
    const declared = box.end - a >= 4 ? u(a, 4) : 0
    const size = declared >= 132 && declared <= box.end - a ? declared : box.end - a
    if (nonzero(a + size, box.end)) {
      hidden(`Extra bytes after a colour profile: ${text(a + size, box.end)}`)
      zero(a + size, box.end)
    }
    const { profile, findings } = rebuildIcc(src.subarray(a, a + size))
    merge(findings)
    if (profile && profile.length <= size) {
      out?.fill(0, a, a + size)
      out?.set(profile, a)
      out?.set([size >>> 24, (size >>> 16) & 255, (size >>> 8) & 255, size & 255], a)
    } else if (findings.length) {
      // Not a sound profile: losing it shifts colours slightly, keeping it keeps whatever is inside.
      zero(box.body, box.end)
      rename(box)
    }
  }
  function boxList(start: number, end: number): Box[] | null {
    const list: Box[] = []
    for (let p = start; p < end;) {
      const b = header(p, end)
      if (!b) return end - p < 8 && !nonzero(p, end) ? list : null
      if (!/^([\x20-\x7e©]{4}|\0{4})$/.test(b.type)) return null
      if (++boxCount > 1e6) corrupt('too many sections')
      list.push(b)
      p = b.end
    }
    return start <= end ? list : null
  }
  function sampleEntries(stsd: Box, handlerType: string) {
    const visual = /^(vide|pict|auxv)$/.test(handlerType)
    if (!visual && handlerType !== 'soun' && handlerType !== 'tmcd') return
    for (const e of children(stsd.body + 8, stsd.end)) {
      let starts = [visual ? 78 : 26]
      if (visual) {
        const a = e.body + 42
        if (a + 32 <= e.end && nonzero(a, a + 32)) {
          add('software', 'low', 'Software used', text(a + 1, a + 1 + Math.min(src[a], 31)) || text(a, a + 32))
          zero(a, a + 32)
        }
      } else if (handlerType === 'soun') {
        // QuickTime versions 1 and 2 put extra fixed fields before the child boxes.
        const v = u(e.body + 8, 2, e.end)
        starts = v === 2 ? [u(e.body + 28, 4, e.end) - 8] : v === 1 && src[stsd.body] === 0 ? [44, 28] : [28]
      }
      let list: Box[] | null = null
      for (const at of starts) if (!list && at >= 8 && e.body + at <= e.end) list = boxList(e.body + at, e.end)
      if (!list) {
        const rest = text(e.body + Math.min(...starts.filter(n => n >= 8), 28), e.end)
        if (/[A-Za-z0-9 _.@:,-]{12,}/.test(rest)) manual(`Text inside a track description: ${rest.replace(/[^\x20-\x7e]+/g, ' ')}`)
        continue
      }
      for (const c of list) {
        if (c.type === 'colr') colourProfile(c)
        else if (!CODEC.has(c.type) && (c.type !== '\0\0\0\0' || nonzero(c.body, c.end))) drop(c)
      }
    }
  }

  // Bytes in mdat that no sample or item points at are not media, so they are leftovers.
  const used: Range[] = []
  let unsure = false, indexed = false
  function leftovers() {
    used.sort((x, y) => x[0] - y[0])
    if (!indexed || used.some(([a, b]) => b > a && !inMdat(a, b))) unsure = true
    let total = 0, peek = '', next = 0
    const look = (a: number, b: number) => {
      if (b <= a || !nonzero(a, b)) return
      // When the tables can't be trusted, only readable text counts as evidence, and nothing is touched.
      let run = 0, at = a
      while (at < b && run < 16) { run = src[at] >= 32 && src[at] < 127 ? run + 1 : 0; at++ }
      if (unsure) { if (run >= 16) manual(`Data no track seems to use: ${text(at - run, Math.min(b, at + 200)).replace(/[^\x20-\x7e]+/g, ' ')}`); return }
      zero(a, b)
      if (b - a < 16) return
      total += b - a
      if (!peek) peek = text(run >= 16 ? at - run : a, Math.min(b, (run >= 16 ? at : a) + 200)).replace(/[^\x20-\x7e]+/g, ' ')
    }
    for (const m of mdats) {
      let done = m.body
      for (; next < used.length && used[next][0] < m.end; next++) {
        const [a, b] = used[next]
        look(done, Math.min(a, m.end))
        done = Math.max(done, Math.min(b, m.end))
      }
      look(done, m.end)
    }
    if (total) add('hidden-data', 'medium', 'Leftover data hidden inside the media', `${total} bytes ${peek}`)
  }

  // ---- top level ----

  const top: Box[] = []
  for (let p = 0; p < len;) {
    const b = header(p, len)
    if (!top.length && !(b && FIRST.has(b.type))) throw new Error('This is not a photo or video file that can be read, or it is damaged.')
    if (b?.type === 'ftyp' && top.length && find(top, 'ftyp')) { trailing(p); break }
    if (!b) {
      if (len - p >= 8 && CRITICAL.has(str(p + 4, p + 8))) corrupt('it is cut off')
      trailing(p)
      break
    }
    if (++boxCount > 1e6) corrupt('too many sections')
    top.push(b)
    p = b.end
  }
  function trailing(p: number) {
    if (!nonzero(p, len)) return
    add('hidden-data', 'medium', 'Extra data hidden after the end of the file', `${len - p} bytes ${text(p, p + 200).replace(/[^\x20-\x7e]+/g, ' ')}`)
    zero(p, len)
  }
  if (!find(top, 'moov') && !find(top, 'meta')) corrupt('the main index is missing')

  const mdats = top.filter(b => b.type === 'mdat')
  function inMdat(a: number, b: number) {
    let lo = 0, hi = mdats.length
    while (lo < hi) { const m = (lo + hi) >> 1; if (mdats[m].body <= a) lo = m + 1; else hi = m }
    return lo > 0 && b <= mdats[lo - 1].end
  }
  // Blanks sample or item data. Returns false if any of it sits somewhere we must not write.
  function wipe(ranges: Range[]): { dirty: boolean; safe: boolean } {
    let dirty = false, safe = true, done = 0
    for (const [a, b] of ranges.sort((x, y) => x[0] - y[0])) {
      if (b <= a || b <= done) continue
      const from = Math.max(a, done)
      done = b
      if (b > len || !nonzero(from, b)) { if (b > len) safe = false; continue }
      if (!inMdat(from, b)) { safe = false; continue }
      dirty = true
      zero(from, b)
    }
    return { dirty, safe }
  }

  // ---- HEIC / AVIF items ----

  function heif(list: Box[]) {
    const idat = find(list, 'idat')
    const hdlr = find(list, 'hdlr')
    if (hdlr) handler(hdlr)
    const dinf = find(list, 'dinf')
    if (dinf) dataRefs(dinf)

    const iprp = find(list, 'iprp')
    for (const ipco of iprp ? inside(iprp).filter(b => b.type === 'ipco') : []) {
      for (const p of children(ipco.body, ipco.end)) {
        if (p.type === 'udes' && nonzero(p.body + 4, p.end)) {
          add('note', 'medium', 'A written description of the picture', text(p.body + 4, p.end))
          zero(p.body + 4, p.end)
        } else if (p.type === 'colr') colourProfile(p)
        else if (p.type === 'uuid' || PADDING.has(p.type)) drop(p) // 'free' keeps the property numbering
      }
    }

    const items = new Map<number, { type: string; mime: string }>()
    const iinf = find(list, 'iinf')
    if (iinf) {
      const wide = u(iinf.body, 1, iinf.end) ? 4 : 2
      for (const e of children(iinf.body + 4 + wide, iinf.end)) {
        if (e.type !== 'infe') { drop(e); continue }
        const v = u(e.body, 1, e.end)
        const idSize = v === 3 ? 4 : 2
        const id = u(e.body + 4, idSize, e.end)
        let p = e.body + 4 + idSize + 2
        const type = v >= 2 ? str(p, (p += 4)) : 'mime'
        if (p > e.end) corrupt('an item entry is cut short')
        const nameEnd = cstrEnd(p, e.end)
        const mime = type === 'mime' ? str(Math.min(nameEnd + 1, e.end), cstrEnd(Math.min(nameEnd + 1, e.end), e.end)) : ''
        items.set(id, { type, mime })
        if (nameEnd > p) {
          add('note', 'low', 'A name stored inside the picture', text(p, nameEnd))
          // Metadata entries lose everything after the type; images only their name.
          zero(p, META_ITEMS.has(type) ? e.end : nameEnd)
        }
      }
    }

    const iloc = find(list, 'iloc')
    if (!iloc) { unsure = true; return }
    indexed = true
    const end = iloc.end
    let p = iloc.body
    const read = (n: number) => { const v = u(p, n, end); p += n; return v }
    const version = read(1)
    read(3)
    if (version > 2) corrupt('unknown item index')
    const sizes = read(2)
    const offSize = sizes >> 12, lenSize = (sizes >> 8) & 15, baseSize = (sizes >> 4) & 15, indexSize = version ? sizes & 15 : 0
    if ([offSize, lenSize, baseSize, indexSize].some(n => n !== 0 && n !== 4 && n !== 8)) corrupt('unknown item index')
    let extents = 0
    for (let n = read(version < 2 ? 2 : 4); n > 0; n--) {
      const id = read(version < 2 ? 2 : 4)
      const method = version ? read(2) & 15 : 0
      const external = read(2)
      const base = read(baseSize)
      const ranges: Range[] = []
      let odd = method > 1
      for (let count = read(2); count > 0; count--) {
        if (++extents > 100000) corrupt('too many item pieces')
        read(indexSize)
        const off = base + read(offSize), size = read(lenSize)
        const a = method === 1 ? (idat?.body ?? len) + off : off
        if (method === 0 && !external) {
          if (size && a + size <= len) used.push([a, a + size])
          else unsure = true
        }
        if (!size || a + size > len || (method === 1 && (!idat || a + size > idat.end))) odd = true
        else ranges.push([a, a + size])
      }
      if (external) unsure = true
      const item = items.get(id)
      if (!item || external || IMAGE_ITEMS.has(item.type)) continue
      if (!META_ITEMS.has(item.type)) { manual(`An unrecognised part of type “${item.type}”`); continue }
      itemData(item, ranges, odd, idat)
    }
  }
  function itemData(item: { type: string; mime: string }, ranges: Range[], odd: boolean, idat: Box | undefined) {
    const parts: Uint8Array[] = []
    let total = 0, dirty = false
    // Only bytes in mdat or idat are read or blanked; an extent aimed at the structure is left to the person.
    const safe = ranges.filter(([a, b]) => {
      const ok = inMdat(a, b) || (idat && a >= idat.body && b <= idat.end)
      if (nonzero(a, b)) ok ? (dirty = true) : (odd = true)
      return ok
    })
    if (odd) manual(`${item.type.trim()} details stored in an unusual way`)
    if (!dirty) return
    for (const [a, b] of safe) {
      const part = src.subarray(a, Math.min(b, a + 4e6 - total))
      parts.push(part)
      if ((total += part.length) >= 4e6) break
    }
    if ((budget -= total) < 0) corrupt('it refers to the same data too many times')
    const data = new Uint8Array(total)
    parts.reduce((at, part) => (data.set(part, at), at + part.length), 0)
    const before = seen.size
    try {
      if (item.type === 'Exif' && total > 4) {
        const skip = data[0] * 2 ** 24 + (data[1] << 16) + (data[2] << 8) + data[3]
        if (skip < total - 4) merge(readTiff(data.subarray(4 + skip), 'bmff-exif'))
      } else if (/xml|xmp/i.test(item.mime)) merge(readXmp(utf8.decode(data), 'bmff-xmp'))
    } catch { /* generic below */ }
    if (seen.size === before) hidden(`${item.type === 'Exif' ? 'Camera details (EXIF)' : item.mime || item.type.trim()}: ${utf8.decode(data.subarray(0, 300)).replace(/[^\x20-\x7e]+/g, ' ')}`)
    for (const [a, b] of safe) zero(a, b)
  }

  // ---- movies ----

  type Trak = { box: Box; id: number; kind: 'media' | 'timecode' | 'meta'; handler: string; ranges: Range[] }
  const traks: Trak[] = []
  const defaults = new Map<number, number>()
  let sampleTotal = 0

  function sampleRanges(stbl: Box[]): Range[] {
    const sz = find(stbl, 'stsz') ?? find(stbl, 'stz2')
    const sc = find(stbl, 'stsc')
    const co = find(stbl, 'stco') ?? find(stbl, 'co64')
    if (find(stbl, 'saio')) unsure = true
    if (!sz || !sc || !co) {
      if (sz || sc || co) unsure = true
      return []
    }
    const fixed = sz.type === 'stsz' ? u(sz.body + 4, 4, sz.end) : 0
    const bits = sz.type === 'stsz' ? 32 : u(sz.body + 7, 1, sz.end)
    const count = u(sz.body + 8, 4, sz.end)
    if (![4, 8, 16, 32].includes(bits) || (sampleTotal += count) > 2e7 || (!fixed && sz.body + 12 + count * bits / 8 > sz.end)) corrupt('a sample table is broken')
    const size = (i: number) => bits === 4 ? (src[sz.body + 12 + (i >> 1)] >> (i & 1 ? 0 : 4)) & 15 : u(sz.body + 12 + i * bits / 8, bits / 8)
    const width = co.type === 'co64' ? 8 : 4
    const chunks = u(co.body + 4, 4, co.end)
    const runs = u(sc.body + 4, 4, sc.end)
    if (co.body + 8 + chunks * width > co.end || sc.body + 8 + runs * 12 > sc.end) corrupt('a sample table is broken')
    const ranges: Range[] = []
    let c = 0, s = 0
    for (let r = 0; c < chunks && s < count; c++) {
      while (r + 1 < runs && u(sc.body + 8 + (r + 1) * 12, 4) <= c + 1) r++
      const n = Math.min(runs ? u(sc.body + 8 + r * 12 + 4, 4) : 0, count - s)
      let bytes = fixed * n
      if (!fixed) for (let i = s; i < s + n; i++) bytes += size(i)
      s += n
      const at = u(co.body + 8 + c * width, width)
      ranges.push([at, at + bytes])
    }
    if (s < count || c < chunks) unsure = true
    return ranges
  }

  function movieTrack(box: Box) {
    let id = 0, type = '', stbl: Box[] = [], stsd: Box | undefined
    for (const c of inside(box)) {
      if (c.type === 'tkhd') { times(c); id = u(c.body + (u(c.body, 1, c.end) === 1 ? 20 : 12), 4, c.end) }
      if (c.type !== 'mdia') continue
      for (const m of inside(c)) {
        if (m.type === 'mdhd') times(m)
        if (m.type === 'hdlr') { type = str(m.body + 8, Math.min(m.body + 12, m.end)); handler(m) }
        if (m.type !== 'minf') continue
        for (const i of inside(m)) {
          if (i.type === 'hdlr') handler(i)
          if (i.type === 'dinf') dataRefs(i)
          if (i.type === 'stbl') { stbl = inside(i); stsd = find(stbl, 'stsd') }
        }
      }
    }
    if (!type) corrupt('a track has no type')
    if (stsd) sampleEntries(stsd, type)
    else unsure = true
    // Old QuickTime sound counts in frames, not bytes, when every sample has "the same size".
    const sz = find(stbl, 'stsz')
    if (type === 'soun' && sz && u(sz.body + 4, 4, sz.end)) unsure = true
    const kind = /^(vide|soun|auxv|pict|text|sbtl|subt|clcp)$/.test(type) ? 'media' : type === 'tmcd' ? 'timecode' : 'meta'
    const trak: Trak = { box, id, kind, handler: type, ranges: sampleRanges(stbl) }
    for (const r of trak.ranges) used.push(r)
    indexed = true
    // Drones hide flight positions in what claims to be a subtitle track.
    if (/^(text|sbtl|subt)$/.test(type) && trak.ranges.some(([a, b]) => b <= len && /GPS|latitude|longitude/i.test(text(a, Math.min(b, a + 512))))) trak.kind = 'meta'
    traks.push(trak)
  }

  const moofs: Box[] = []
  for (const b of top) {
    if (b.type === 'moov') {
      if (find(children(b.body, b.end), 'cmov')) corrupt('its index is compressed')
      for (const c of inside(b)) {
        if (c.type === 'mvhd') times(c)
        if (c.type === 'trak') movieTrack(c)
        if (c.type === 'mvex') for (const t of inside(c)) if (t.type === 'trex') defaults.set(u(t.body + 4, 4, t.end), u(t.body + 16, 4, t.end))
      }
    } else if (b.type === 'meta') {
      const list = children(Math.min(metaBody(b), b.end), b.end)
      const hdlr = find(list, 'hdlr')
      // Without a movie index this is the only one there is, so it has to survive.
      if (!find(top, 'moov') || find(list, 'iloc') || (hdlr && str(hdlr.body + 8, Math.min(hdlr.body + 12, hdlr.end)) === 'pict')) heif(sweep(list, KEEP.heif))
      else drop(b)
    } else if (b.type === 'moof') moofs.push(b)
    else if (PADDING.has(b.type) || !TOP.has(b.type)) {
      describe(b)
      zero(b.body, b.end)
      // Keep our own rename out of the way of trailing zeros, which have no real box header.
      if (b.type !== '\0\0\0\0') rename(b)
    }
  }

  // Fragments: find where each metadata track's samples are.
  const byId = new Map(traks.map(t => [t.id, t]))
  const fragments: { box: Box; trak: Trak; removable: boolean; ranges: Range[] }[] = []
  for (const moof of moofs) {
    const trafs = inside(moof).filter(c => c.type === 'traf').map(box => {
      const list = inside(box)
      const tfhd = find(list, 'tfhd') ?? corrupt('a fragment has no header')
      return { box, list, tfhd, flags: u(tfhd.body, 4, tfhd.end) & 0xffffff }
    })
    const independent = trafs.every(t => t.flags & 0x20001)
    let previousEnd = moof.at
    trafs.forEach(({ box, list, tfhd, flags }, index) => {
      let p = tfhd.body + 4
      const read = (n: number) => { const v = u(p, n, tfhd.end); p += n; return v }
      const id = read(4)
      const base = flags & 1 ? read(8) : flags & 0x20000 ? moof.at : previousEnd
      if (flags & 2) read(4)
      if (flags & 8) read(4)
      const size = flags & 0x10 ? read(4) : defaults.get(id) ?? 0
      const sizeKnown = flags & 0x10 || defaults.has(id)
      if (find(list, 'saio')) unsure = true
      let at = base
      const ranges: Range[] = []
      for (const trun of list.filter(c => c.type === 'trun')) {
        const f = u(trun.body, 4, trun.end) & 0xffffff
        const count = u(trun.body + 4, 4, trun.end)
        let q = trun.body + 8
        if (f & 1) { const o = u(q, 4, trun.end); at = base + (o > 0x7fffffff ? o - 2 ** 32 : o); q += 4 }
        if (f & 4) q += 4
        const row = [0x100, 0x200, 0x400, 0x800].filter(bit => f & bit).length * 4
        if ((sampleTotal += count) > 2e7 || q + count * row > trun.end) corrupt('a fragment table is broken')
        let bytes = 0
        if (f & 0x200) for (let i = 0, s = q + (f & 0x100 ? 4 : 0); i < count; i++) bytes += u(s + i * row, 4)
        else { bytes = size * count; if (count && !sizeKnown) unsure = true }
        if (at < 0) corrupt('a fragment points outside the file')
        ranges.push([at, at + bytes])
        used.push([at, at + bytes])
        at += bytes
      }
      previousEnd = at
      const trak = byId.get(id)
      if (trak && trak.kind !== 'media') fragments.push({ box, trak, removable: independent || index === trafs.length - 1, ranges })
    })
  }

  for (const t of traks) {
    if (t.kind === 'media') continue
    const own = fragments.filter(f => f.trak === t)
    const ranges = [...t.ranges]
    for (const f of own) for (const r of f.ranges) ranges.push(r)
    const sample = ranges.find(([a, b]) => b <= len && nonzero(a, b))
    const peek = sample ? text(sample[0], Math.min(sample[1], sample[0] + 200)).replace(/[^\x20-\x7e]+/g, ' ') : ''
    const { dirty, safe } = wipe(ranges)
    if (t.kind === 'timecode') {
      if (dirty) add('time', 'low', 'When it was filmed', 'A clock time code recorded alongside the video')
      if (!safe) manual('A time code track we could not reach')
      continue
    }
    const label = `A hidden “${t.handler}” track that records details moment by moment, such as position and movement`
    if (!safe) { manual(label); continue }
    // An empty metadata track still gets removed, and reported so scan and clean agree.
    if (dirty || nonzero(t.box.body, t.box.end)) add('timed-metadata', 'high', 'A hidden track logging location or movement', `${label}. ${peek}`)
    zero(t.box.body, t.box.end)
    rename(t.box)
    for (const f of own) if (f.removable) { zero(f.box.body, f.box.end); rename(f.box) }
  }
  leftovers()
  return found
}

function guarded(bytes: Bytes, out: Bytes | null): Finding[] {
  try {
    return run(bytes, out)
  } catch (e) {
    if (e instanceof RangeError || e instanceof TypeError) corrupt('its structure does not add up')
    throw e
  }
}

export async function scanBmff(bytes: Bytes): Promise<Finding[]> {
  return guarded(bytes, null)
}

export async function cleanBmff(bytes: Bytes): Promise<Bytes> {
  const out = new Uint8Array(bytes) // not slice(): on a Node Buffer that would not copy
  guarded(bytes, out)
  return out
}
