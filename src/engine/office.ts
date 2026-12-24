import type { Bytes, Finding, Severity } from './types.ts'
import { detect } from './detect.ts'
import type { Match } from './detect.ts'
import { scanImage, cleanImage } from './image.ts'
import { readZip, writeZip } from './zip.ts'

type Replace = (kind: string, value: string) => string

// ---------------------------------------------------------------- XML

/** Every node keeps its source text, so whatever is not edited is written back unchanged. */
interface Node {
  /** "w:del" with a fixed prefix per namespace; '#t' text, '#c' CDATA, '#o' anything else. */
  tag: string
  raw: string
  close: string
  kids: Node[]
  up: Node | null
  ns: Record<string, string>
  dead?: boolean
  unwrap?: boolean
}

const OX = 'http://schemas.openxmlformats.org/', STRICT = 'http://purl.oclc.org/ooxml/', MS = 'http://schemas.microsoft.com/office/'
const NS = new Map<string, string>([
  ['urn:schemas-microsoft-com:vml', 'v'], ['urn:schemas-microsoft-com:office:office', 'o'], ['urn:schemas-microsoft-com:office:excel', 'xvml'],
  [OX + 'markup-compatibility/2006', 'mc'], [OX + 'package/2006/relationships', 'rel'], [OX + 'package/2006/content-types', 'ct'],
  [MS + 'spreadsheetml/2010/11/ac', 'x15ac'],
])
for (const [k, t, s] of [
  ['w', 'wordprocessingml/2006/main', 'wordprocessingml/main'], ['a', 'drawingml/2006/main', 'drawingml/main'],
  ['x', 'spreadsheetml/2006/main', 'spreadsheetml/main'], ['p', 'presentationml/2006/main', 'presentationml/main'],
  ['r', 'officeDocument/2006/relationships', 'officeDocument/relationships'], ['c', 'drawingml/2006/chart', 'drawingml/chart'],
  ['m', 'officeDocument/2006/math', 'officeDocument/math'], ['wp', 'drawingml/2006/wordprocessingDrawing', 'drawingml/wordprocessingDrawing'],
]) NS.set(OX + t, k).set(STRICT + s, k)

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
const dec = (s: string) => !s.includes('&') ? s : s.replace(/&(#x[0-9a-fA-F]{1,6}|#\d{1,7}|amp|lt|gt|quot|apos);/g, (all, e: string) => {
  if (e[0] !== '#') return ENTITIES[e]
  const n = e[1] === 'x' ? parseInt(e.slice(2), 16) : +e.slice(1)
  return n <= 0x10ffff ? String.fromCodePoint(n) : all
})
const enc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

// The lookbehind and lookaheads stop these from going quadratic on hostile input.
const ATTR = /(?<![^\s=/<>"'])([^\s=/<>"']+)\s*=\s*("[^"]*"|'[^']*')/g
const damaged = () => new Error('This file is damaged: part of it is not valid XML.')

const node = (tag: string, raw: string, up: Node | null, ns: Record<string, string>): Node => ({ tag, raw, close: '', kids: [], up, ns })

function canon(q: string, ns: Record<string, string>): string {
  const i = q.indexOf(':')
  const prefix = i < 0 ? '' : q.slice(0, i), uri = ns[prefix]
  return (uri === undefined ? prefix : NS.get(uri) ?? '?') + ':' + q.slice(i + 1)
}

function parse(src: string, tolerant: boolean): Node {
  const root = node('#root', '', null, {})
  const stack: Node[] = [root], names: string[] = [''], open = new Map<string, number>()
  const tag = /<(\/?)([^\s/<>"'!?]+)(?![^\s/<>"'!?])[^<>"']*(?:(?:"[^"]*"|'[^']*')[^<>"']*)*>/y
  let at = 0
  const leaf = (kind: string, end: number) => {
    const top = stack[stack.length - 1]
    top.kids.push(node(kind, src.slice(at, end), top, top.ns))
    at = end
  }
  const until = (mark: string, from: number) => {
    const i = src.indexOf(mark, from)
    if (i < 0) throw damaged()
    return i + mark.length
  }
  while (at < src.length) {
    if (src[at] !== '<') {
      const i = src.indexOf('<', at)
      leaf('#t', i < 0 ? src.length : i)
    } else if (src.startsWith('<!--', at)) leaf('#o', until('-->', at + 4))
    else if (src.startsWith('<![CDATA[', at)) leaf('#c', until(']]>', at + 9))
    else if (src.startsWith('<?', at)) leaf('#o', until('?>', at + 2))
    else if (src[at + 1] === '!') throw new Error('This file contains XML document type or entity declarations, which are unsafe. It was not opened.')
    else {
      tag.lastIndex = at
      const m = tag.exec(src)
      if (!m) throw damaged()
      const [all, slash, q] = m
      if (slash) {
        if (!open.get(q)) {
          if (!tolerant) throw damaged()
          leaf('#o', at + all.length)
          continue
        }
        for (;;) {
          const n = stack.pop()!, name = names.pop()!
          open.set(name, open.get(name)! - 1)
          if (name === q) {
            n.close = all
            break
          }
          if (!tolerant) throw damaged()
        }
      } else {
        const top = stack[stack.length - 1]
        let ns = top.ns
        if (all.includes('xmlns')) {
          ns = { ...ns }
          for (const a of all.matchAll(ATTR)) if (a[1] === 'xmlns' || a[1].startsWith('xmlns:')) ns[a[1].slice(6)] = dec(a[2].slice(1, -1))
        }
        const n = node(canon(q, ns), all, top, ns)
        top.kids.push(n)
        if (!all.endsWith('/>')) {
          stack.push(n)
          names.push(q)
          open.set(q, (open.get(q) ?? 0) + 1)
          if (stack.length > 5000) throw new Error('This file is nested too deeply to open safely.')
        }
      }
      at += all.length
    }
  }
  if (!tolerant && (stack.length > 1 || !root.kids.some((k) => k.tag[0] !== '#'))) throw damaged()
  return root
}

function serialize(root: Node): string {
  const out: string[] = [], stack: (Node | string)[] = [root]
  while (stack.length) {
    const n = stack.pop()!
    if (typeof n === 'string') out.push(n)
    else if (!n.dead) {
      if (!n.unwrap) {
        out.push(n.raw)
        stack.push(n.close)
      }
      for (let i = n.kids.length - 1; i >= 0; i--) stack.push(n.kids[i])
    }
  }
  return out.join('')
}

/** Pre-order, skipping removed subtrees (also ones removed while walking). */
function* walk(root: Node): Generator<Node> {
  const stack = [root]
  while (stack.length) {
    const n = stack.pop()!
    if (n.dead) continue
    yield n
    if (!n.dead) for (let i = n.kids.length - 1; i >= 0; i--) stack.push(n.kids[i])
  }
}

function attr(n: Node, name: string): string | undefined {
  for (const a of n.raw.matchAll(ATTR)) if ((a[1].includes(':') ? canon(a[1], n.ns) : a[1]) === name) return dec(a[2].slice(1, -1))
  return undefined
}
const attrs = (n: Node) => [...n.raw.matchAll(ATTR)].map((a) => [a[1].includes(':') ? canon(a[1], n.ns) : a[1], dec(a[2].slice(1, -1))] as const)

/** value null removes the attribute, rename changes its name. */
function setAttr(n: Node, name: string, value: string | null, rename?: string): void {
  let found = false
  n.raw = n.raw.replace(new RegExp('(?<!\\s)\\s+' + ATTR.source, 'g'), (all, q: string, v: string) => {
    if ((q.includes(':') ? canon(q, n.ns) : q) !== name) return all
    found = true
    return value === null ? '' : ` ${rename ?? q}="${enc(value)}"`
  })
  if (!found && value !== null) n.raw = n.raw.replace(/(?<!\s)\s*(\/?)>$/, (_, slash) => ` ${name}="${enc(value)}"${slash}>`)
}

const content = (t: Node) => t.tag === '#c' ? t.raw.slice(9, -3) : dec(t.raw)
const own = (n: Node) => n.kids.filter((k) => !k.dead && (k.tag === '#t' || k.tag === '#c')).map(content).join('')
const kid = (n: Node | undefined, tag: string) => n?.kids.find((k) => !k.dead && k.tag === tag)
const elements = (n: Node) => n.kids.filter((k) => !k.dead && k.tag[0] !== '#')
const all = (root: Node | undefined, tag: string) => root ? [...walk(root)].filter((n) => n.tag === tag) : []
const prefix = (n: Node) => n.raw.slice(1).match(/^(?:[^\s/:>]+:)?/)![0]
const on = (n: Node | undefined) => !!n && !['0', 'false', 'off'].includes(attr(n, 'w:val') ?? '')
const yes = (v: string | undefined) => v === '1' || v === 'true' || v === 'on'

const BLOCK = /^(?:w:p|a:p|x:si|x:row|x:c|w:tab|w:br|a:br)$|:(?:comment|text|cm)$/
/** Readable text of a subtree, for evidence only. */
function textOf(n: Node | undefined, max = 600): string {
  if (!n) return ''
  let s = ''
  for (const k of walk(n)) {
    if (k.tag === '#t' || k.tag === '#c') s += content(k)
    else if (BLOCK.test(k.tag)) s += ' '
    if (s.length > max * 4) break
  }
  return s.replace(/\s+/g, ' ').trim().slice(0, max)
}

const tidy = (s: string) => {
  const t = s.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim()
  return t.length > 300 ? t.slice(0, 299) + '…' : t
}

function decodePart(b: Bytes): string {
  const le = (b[0] === 0xff && b[1] === 0xfe) || (b[0] === 0x3c && b[1] === 0)
  const be = (b[0] === 0xfe && b[1] === 0xff) || (b[0] === 0 && b[1] === 0x3c)
  try {
    const s = new TextDecoder(le ? 'utf-16le' : be ? 'utf-16be' : 'utf-8', { fatal: true, ignoreBOM: true }).decode(b)
    return le || be ? s.replace(/^\uFEFF/, '').replace(/^(<\?xml[^>]*encoding=["'])[^"']*/, '$1UTF-8') : s
  } catch {
    throw damaged()
  }
}

// ---------------------------------------------------------------- multi-string search

/** Aho-Corasick: every occurrence of any pattern in one pass, however many patterns there are. */
function matcher(patterns: string[]): (text: string, hit: (start: number, pattern: number) => void) => void {
  const next: Map<string, number>[] = [new Map()], fail = [0], ends: number[] = [-1], link = [0]
  patterns.forEach((p, i) => {
    let s = 0
    for (let j = 0; j < p.length; j++) {
      let t = next[s].get(p[j])
      if (t === undefined) {
        t = next.push(new Map()) - 1
        fail.push(0)
        ends.push(-1)
        link.push(0)
        next[s].set(p[j], t)
      }
      s = t
    }
    ends[s] = i
  })
  const step = (s: number, c: string) => {
    while (s && !next[s].has(c)) s = fail[s]
    return next[s].get(c) ?? 0
  }
  const queue = [...next[0].values()]
  for (let q = 0; q < queue.length; q++) {
    for (const [c, t] of next[queue[q]]) {
      fail[t] = step(fail[queue[q]], c)
      link[t] = ends[fail[t]] >= 0 ? fail[t] : link[fail[t]]
      queue.push(t)
    }
  }
  return (text, hit) => {
    let s = 0
    for (let i = 0; i < text.length; i++) {
      s = step(s, text[i])
      // Only the longest pattern ending here matters for covering text: shorter ones lie inside it.
      const e = ends[s] >= 0 ? s : link[s]
      if (e) hit(i + 1 - patterns[ends[e]].length, ends[e])
    }
  }
}

// ---------------------------------------------------------------- package

interface Rel { id: string; type: string; target: string; external: boolean; node: Node; part?: string }

const CONTENT_TYPES = '[Content_Types].xml'
const relsName = (part: string) => {
  const i = part.lastIndexOf('/') + 1
  return `${part.slice(0, i)}_rels/${part.slice(i)}.rels`
}

function resolve(from: string, target: string): string {
  const path = target.split('#')[0]
  const out: string[] = []
  for (const seg of (path.startsWith('/') ? path : from.slice(0, from.lastIndexOf('/') + 1) + path).split('/')) {
    if (seg === '..') out.pop()
    else if (seg && seg !== '.') out.push(seg)
  }
  return out.join('/')
}

const LOCAL = /^(?:file:|[a-z]:[\\/]|\\\\|\/(?:Users|home|Volumes)\/)|\\/i
const REMOTE = /^(?:https?:|ftp:|\/\/)/i
const BLANK_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII='
/** Relationship types that are only ever used through an id in the source part. */
const BY_ID = new Set(['image', 'hyperlink', 'video', 'audio', 'media', 'chart', 'oleObject', 'package', 'control'])
/** Parts that only hold hidden baggage, by the type of the relationship pointing at them. */
const DROP: Record<string, [kind: string, severity: Severity, title: string]> = {}
for (const [types, ...info] of [
  ['comments commentsExtended commentsIds commentsExtensible people threadedComment person commentAuthors authors', 'comment', 'medium', 'Comments and who wrote them'],
  ['notesSlide', 'speaker-notes', 'medium', 'Speaker notes'],
  ['thumbnail', 'thumbnail', 'medium', 'A preview picture of the file'],
  ['customXml customXmlProps', 'custom-xml', 'medium', 'Extra data stored inside the file'],
  ['printerSettings', 'printer', 'low', 'Your printer settings'],
  ['revisionHeaders revisionLog usernames revisionInfo changesInfo', 'change-history', 'high', 'History of earlier changes'],
  ['origin signature certificate', 'signature', 'medium', 'A digital signature with the signer’s details'],
  ['tags', 'tags', 'low', 'Hidden tags added by software'],
  ['glossaryDocument', 'building-blocks', 'medium', 'Saved text snippets tucked inside the file'],
] as [string, string, Severity, string][]) for (const t of types.split(' ')) DROP[t] = info

const PROPS: [RegExp, string, Severity, string][] = [
  [/^(creator|lastModifiedBy)$/, 'author', 'high', 'Who wrote it'],
  [/^(Company|Manager)$/, 'company', 'medium', 'Company and manager'],
  [/^(title|subject|keywords|description|category|contentStatus)$/, 'description', 'medium', 'Title, subject and keywords'],
  [/^(created|modified|lastPrinted|TotalTime|revision)$/, 'history', 'low', 'When it was made and how long it was edited'],
  [/^Template$/, 'template', 'low', 'Template it was made from'],
]

const TEXT = new Set('w:t a:t m:t x:t c:v x:v w:instrText x:f x:formula1 x:formula2 x:definedName x:oddHeader x:oddFooter x:evenHeader x:evenFooter x:firstHeader x:firstFooter'.split(' '))
const FORMULA = new Set('x:f x:formula1 x:formula2 x:definedName'.split(' '))
const TEXT_ATTRS = new Set(['descr', 'title', 'tooltip', 'tip', 'instr', 'w:instr', 'string', 'alt', 'display', 'o:title', 'w:displayText', 'w:value', 'prompt', 'promptTitle', 'error', 'errorTitle'])
/** Elements whose `name` repeats visible text (a column header) or often holds a file name. */
const NAMED = /^(?:x:tableColumn|x:cacheField|wp:docPr|\w+:cNvPr|\?:cNvPr)$/
const NUMERIC_KINDS = new Set(['card', 'aadhaar', 'phone', 'word'])
/** Other attributes that hold free text, safe to rewrite. */
const FREE = new Set([
  ...['alias', 'tag', 'statusText', 'helpText', 'listEntry', 'attr', 'docPart', 'attachedSchema', 'lvlText', 'description'].map((t) => `w:${t} w:val`),
  'w:customXml w:element', 'w:smartTag w:element', 'w:permStart w:ed',
  'x:definedName comment', 'x:customWorkbookView name', 'x:protectedRange name', 'x:scenario name', 'x:scenario user', 'x:scenario comment', 'x:inputCells val',
  'x:table comment', 'x:tableColumn totalsRowLabel', 'x:hyperlink location', 'x:s v',
  'p:cSld name', 'p:custShow name', '?:section name', 'a:hlinkClick action', 'p:sldLayout matchingName', 'a:theme name', 'a:clrScheme name', 'a:fontScheme name',
])
const isFree = (n: Node, k: string) => TEXT_ATTRS.has(k) || (k === 'name' && NAMED.test(n.tag)) || FREE.has(`${n.tag} ${k}`) ||
  (k === 'w:val' && ((n.tag === 'w:default' && n.up!.tag === 'w:textInput') || (n.tag === 'w:name' && n.up!.tag === 'w:docPartPr')))
/** Names that other things refer to: renaming them would break the file, so the person has to. */
const REFERENCED: Record<string, string> = {
  'x:sheet name': 'a sheet name', 'x:definedName name': 'a defined name', 'x:table name': 'a table name', 'x:table displayName': 'a table name',
  'w:font w:name': 'a font name', 'w:bookmarkStart w:name': 'a bookmark name', 'x:sheetPr codeName': 'a sheet’s code name',
  'x:cellStyle name': 'a cell style name', 'x:numFmt formatCode': 'a number format',
}
const STANDARD_NS = /^(?:https?:\/\/(?:schemas\.(?:openxmlformats|microsoft)\.|purl\.|www\.w3\.org)|urn:schemas-microsoft-com:)/
const nearWhite = (rgb: string | undefined) => !!rgb && /^(?:[0-9a-f]{2})?(?:f[0-9a-f]){3}$/i.test(rgb)
const darkShading = (shd: Node | undefined) => !!shd && (attr(shd, 'w:themeFill') !== undefined || !['auto', undefined].includes(attr(shd, 'w:fill')) && !nearWhite(attr(shd, 'w:fill')))
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const RSID = /(?<!\s)\s+[\w.-]+:(?:rsid\w*)\s*=\s*(?:"[^"]*"|'[^']*')/g

interface Seg { text: string; set?: (s: string) => void }
interface Group { segs: Seg[]; where: string; numeric?: boolean; labels?: string[]; matches?: Match[] }

/** detect(), repeated with found values blanked so that nothing hides behind an overlapping match. */
function findAll(text: string, words: readonly string[]): Match[] {
  const found: Match[] = []
  let t = text
  for (let round = 0; round < 3; round++) {
    const more = detect(t, words).filter((m) => m.kind === 'invisible-text' || /[\p{L}\p{N}]/u.test(t.slice(m.start, m.end)))
    if (!more.length) break
    found.push(...more)
    for (const m of more) t = t.slice(0, m.start) + '█'.repeat(m.end - m.start) + t.slice(m.end)
  }
  return found
}

// ---------------------------------------------------------------- the one pass that both scans and cleans

async function run(bytes: Bytes, words: readonly string[], keep: ReadonlySet<string>, replacement: Replace) {
  if (bytes[0] === 0xd0 && bytes[1] === 0xcf) throw new Error('This file is password-protected or in the old .doc/.xls/.ppt format. Save it as .docx, .xlsx or .pptx without a password.')
  const files = await readZip(bytes)
  for (const name of [...files.keys()]) if (name.endsWith('/') && !files.get(name)!.length) files.delete(name)
  if (!files.has(CONTENT_TYPES) || !files.has('_rels/.rels')) throw new Error('This is not a Word, Excel or PowerPoint file.')

  const found = new Map<string, Finding & { parts: Set<string> }>()
  const add = (id: string, kind: string, severity: Severity, title: string, fix: Finding['fix'], evidence: string, where?: string) => {
    let f = found.get(id)
    if (!f) found.set(id, f = { id, kind, severity, title, fix, evidence: '', where, parts: new Set() })
    const e = tidy(evidence)
    if (e && f.evidence.length < 320) f.parts.add(e)
    f.evidence = tidy([...f.parts].join(' · '))
  }

  const docs = new Map<string, { root: Node; text: string }>()
  let xmlSize = 0
  const load = (name: string): Node | undefined => {
    const cached = docs.get(name)
    if (cached) return cached.root
    const data = files.get(name)
    if (!data) return undefined
    // shortcut: the node tree costs many times the XML size; stream huge parts if real files hit this.
    if ((xmlSize += data.length) > 150 * 1024 * 1024) throw new Error('This file is too large to check.')
    const text = decodePart(data)
    const root = parse(text, /\.vml$/i.test(name))
    docs.set(name, { root, text })
    return root
  }

  const types = load(CONTENT_TYPES)!
  const defaults = new Map<string, string>(), overrides = new Map<string, string>()
  for (const n of walk(types)) {
    if (n.tag === 'ct:Default') defaults.set((attr(n, 'Extension') ?? '').toLowerCase(), attr(n, 'ContentType') ?? '')
    if (n.tag === 'ct:Override') overrides.set((attr(n, 'PartName') ?? '').slice(1).toLowerCase(), attr(n, 'ContentType') ?? '')
  }
  const ext = (name: string) => name.slice(name.lastIndexOf('.') + 1).toLowerCase()
  const contentType = (name: string) => overrides.get(name.toLowerCase()) ?? defaults.get(ext(name)) ?? ''
  const notXml = new Set<string>()
  const isHtml = (name: string) => /html|rfc822|rtf/i.test(contentType(name)) || /^(?:html?|xhtml|mht|mhtml|rtf|txt)$/.test(ext(name))
  const startsLikeXml = (name: string) => /^(?:\xEF\xBB\xBF|\xFF\xFE|\xFE\xFF)?[\s\0]*</.test(String.fromCharCode(...files.get(name)!.subarray(0, 200)))
  const isXml = (name: string): boolean => {
    const type = contentType(name)
    if (!files.has(name) || isHtml(name) || notXml.has(name)) return false
    if (/^(xml|rels|vml)$/.test(ext(name)) || (/[+/]xml$/i.test(type) && !/svg/i.test(type))) return true
    // Undeclared markup (SVG, oddly typed parts) is read as XML when it parses, as plain text when not.
    if (!startsLikeXml(name)) return false
    try {
      load(name)
      return true
    } catch {
      notXml.add(name)
      return false
    }
  }

  // Part names are case-insensitive in Office packages.
  const byLower = new Map([...files.keys()].map((n) => [n.toLowerCase(), n]))
  const relCache = new Map<string, Rel[]>()
  const relsOf = (part: string): Rel[] => {
    let list = relCache.get(part)
    if (list) return list
    const name = byLower.get((part ? relsName(part) : '_rels/.rels').toLowerCase())
    list = all(name ? load(name) : undefined, 'rel:Relationship').map((n) => {
      const target = attr(n, 'Target') ?? '', external = attr(n, 'TargetMode') === 'External'
      let hit: string | undefined
      if (!external) {
        const path = resolve(part, target)
        hit = byLower.get(path.toLowerCase())
        if (!hit) try { hit = byLower.get(decodeURIComponent(path).toLowerCase()) } catch { /* not percent-encoded */ }
      }
      return { id: attr(n, 'Id') ?? '', type: (attr(n, 'Type') ?? '').split('/').pop()!, target, external, node: n, part: hit }
    })
    relCache.set(part, list)
    return list
  }
  const reach = () => {
    const seen = new Set<string>([''])
    for (const part of seen) for (const r of relsOf(part)) if (!r.node.dead && r.part && !dropped.has(r.part)) seen.add(r.part)
    seen.delete('')
    return seen
  }

  const dropped = new Set<string>()
  const reachable = reach()
  const keepNames = new Set([CONTENT_TYPES, '_rels/.rels', ...[...reachable].map((p) => byLower.get(relsName(p).toLowerCase()) ?? '')])
  for (const name of files.keys()) {
    if (reachable.has(name) || keepNames.has(name)) continue
    let sample = ''
    try { if (/^(xml|rels|vml)$/.test(ext(name))) sample = textOf(load(name), 100) } catch { /* unreadable leftovers are dropped all the same */ }
    add('leftover', 'leftover', 'medium', 'Leftover files hidden inside', 'always', sample ? `${name}: ${sample}` : name)
    dropped.add(name)
  }

  const parts = [...reachable]
  const incoming = new Map<string, Set<string>>()
  for (const p of ['', ...parts]) for (const r of relsOf(p)) if (r.part) {
    let s = incoming.get(r.part)
    if (!s) incoming.set(r.part, s = new Set())
    s.add(r.type)
  }
  const is = (part: string, ...t: string[]) => t.some((x) => incoming.get(part)?.has(x))
  const xml = (part: string) => isXml(part) && !dropped.has(part) ? load(part) : undefined
  /** Parts of one relationship type. */
  const typed = (...t: string[]) => parts.filter((p) => !dropped.has(p) && is(p, ...t))

  // ---- names for places
  const label = new Map<string, string>()
  const sheetName = new Map<string, string>(), sheetState = new Map<string, string>()
  for (const p of parts) {
    if (is(p, 'officeDocument')) {
      label.set(p, 'Document')
      const root = xml(p)
      const rels = new Map(relsOf(p).map((r) => [r.id, r.part]))
      for (const s of all(root, 'x:sheet')) {
        const part = rels.get(attr(s, 'r:id') ?? '')
        if (part) {
          sheetName.set(part, attr(s, 'name') ?? '?')
          sheetState.set(part, attr(s, 'state') ?? '')
          label.set(part, 'Sheet ' + attr(s, 'name'))
        }
      }
      all(root, 'p:sldId').forEach((s, i) => {
        const part = rels.get(attr(s, 'r:id') ?? '')
        if (part) label.set(part, 'Slide ' + (i + 1))
      })
    }
  }
  for (const [type, word] of [['header', 'Header'], ['footer', 'Footer'], ['footnotes', 'Footnote'], ['endnotes', 'Endnote'], ['chart', 'Chart']]) for (const p of typed(type)) label.set(p, word)
  const at = (part: string) => label.get(part) ?? part.split('/').pop()!

  // ---- document properties
  for (const p of typed('core-properties', 'extended-properties', 'custom-properties')) {
    const root = load(p)!
    const top = elements(root)[0]
    let rest = '', named = false
    for (const n of top ? elements(top) : []) {
      const name = n.tag.slice(n.tag.indexOf(':') + 1), value = textOf(n, 300)
      if (!value) continue
      if (is(p, 'custom-properties')) add('custom-properties', 'custom-properties', 'medium', 'Custom file properties', 'always', `${attr(n, 'name')}: ${value}`)
      else {
        const rule = PROPS.find((r) => r[0].test(name))
        if (rule) { add(rule[1], rule[1], rule[2], rule[3], 'always', value); named = true }
        else rest += `${name}: ${value}; `
      }
    }
    if (rest || !named) add('properties', 'properties', 'low', 'Other file properties', 'always', rest || 'An empty list of properties')
    dropped.add(p)
  }

  // ---- parts that are pure baggage
  for (const p of parts) {
    const type = [...incoming.get(p) ?? []].find((t) => DROP[t])
    if (!type) continue
    const [kind, severity, title] = DROP[type]
    let text = ''
    const root = isXml(p) ? load(p) : undefined
    if (root && kind === 'speaker-notes') text = all(root, 'a:p').map((n) => all(n, 'a:fld').length ? '' : textOf(n)).join(' ').trim()
    else if (root && kind === 'comment') {
      const who = [...walk(root)].flatMap((n) => attrs(n).filter(([k]) => /(?:^|:)(?:author|name|displayName|userId)$/.test(k)).map(([, v]) => v))
      text = [...new Set(who), textOf(root)].filter(Boolean).join(': ')
    } else if (root) text = textOf(root, 200)
    add(kind, kind, severity, title, 'always', text || p, kind === 'speaker-notes' ? relsOf(p).map((r) => r.part && label.get(r.part)).find(Boolean) : undefined)
    dropped.add(p)
  }

  // ---- parts that are in the relationships but in no list, so never shown
  for (const p of parts) {
    if (dropped.has(p)) continue
    const unlisted = relsOf(p).filter((r) => /^(?:header|footer|slide|worksheet|chartsheet|aFChunk)$/.test(r.type) && !r.external)
    if (!unlisted.length) continue
    const root = xml(p)
    if (!root) continue
    const referenced = new Set<string>()
    for (const n of walk(root)) if (n.tag[0] !== '#') for (const [k, v] of attrs(n)) if (k.startsWith('r:')) referenced.add(v)
    for (const r of unlisted) {
      if (referenced.has(r.id)) continue
      r.node.dead = true
      const inner = !r.part ? '' : isXml(r.part) ? textOf(load(r.part), 200) : new TextDecoder().decode(files.get(r.part)!.subarray(0, 2000)).replace(/<[^<>]*>/g, ' ').trim()
      add('unlisted', 'leftover', 'high', 'Pages or sheets that are never shown', 'always', inner || r.target, at(p))
    }
  }
  const stillThere = reach()
  for (const p of parts) if (!stillThere.has(p)) dropped.add(p)

  // ---- external data connections
  for (const p of typed('connections')) {
    const inUse = typed('queryTable').length > 0 || typed('pivotCacheDefinition').some((d) => all(load(d), 'x:cacheSource').some((n) => attr(n, 'type') === 'external'))
    const info = [...walk(load(p)!)].flatMap((n) => attrs(n).filter(([k]) => /^(connection|command|sourceFile|odcFile|url|name)$/.test(k)).map(([, v]) => v)).join(' ')
    add('connection', 'connection', 'high', 'Connection to an outside data source', inUse ? 'manual' : 'always',
      (inUse ? 'Remove it under Data > Queries & Connections. ' : '') + info)
    if (!inUse) dropped.add(p)
  }

  // ---- things we can see but not safely remove
  for (const p of parts) {
    if (dropped.has(p)) continue
    const manual = (kind: string, severity: Severity, title: string, advice: string) => add(`${kind}:${p}`, kind, severity, title, 'manual', advice, p)
    if (is(p, 'vbaProject') || /vbaProject\.bin$/i.test(p)) manual('macros', 'medium', 'Macros (small programs)', 'Save as a normal .docx, .xlsx or .pptx to leave them out.')
    else if (is(p, 'package') && parts.some((c) => is(c, 'chart') && relsOf(c).some((r) => r.part === p))) manual('chart-data', 'high', 'The full data behind a chart', 'The chart carries a whole spreadsheet. Paste the chart as a picture to remove it.')
    else if (is(p, 'oleObject', 'package', 'control') || /(^|\/)(embeddings|activeX)\//i.test(p)) manual('embedded-file', 'high', 'A whole file inside this file', 'Delete the embedded object, or replace it with a picture. Its contents were not checked.')
    else if (is(p, 'pivotCacheRecords')) manual('pivot-cache', 'high', 'Source data behind a pivot table', 'Copy the pivot table and paste it as values, then delete the original.')
    else if (is(p, 'externalLink')) manual('external-link', 'medium', 'Copied values from another workbook', 'Use Data > Edit Links > Break Link. ' + textOf(load(p), 150))
  }

  // ---- targets outside the file
  let blank = ''
  for (const p of ['', ...parts]) {
    if (dropped.has(p)) continue
    const removed: string[] = [], embedded = new Set<string>()
    for (const r of relsOf(p)) {
      if (!r.external || r.node.dead) continue
      const local = LOCAL.test(r.target), remote = REMOTE.test(r.target)
      const where = at(p)
      const retarget = (to: string) => setAttr(r.node, 'Target', r.target = to)
      if (r.type === 'hyperlink') {
        if (!local) continue
        add('local-path', 'local-path', 'high', 'A folder path on your computer', 'always', r.target, where)
        removed.push(r.id)
        r.node.dead = true
      } else if (r.type === 'attachedTemplate') {
        add(remote ? 'remote-template' : 'local-path', remote ? 'remote-content' : 'local-path', 'high', remote ? 'Loads a template from the internet when opened' : 'A folder path on your computer', 'always', r.target, where)
        removed.push(r.id)
        r.node.dead = true
      } else if (r.type === 'image') {
        add(remote ? 'tracking' : 'linked-image', remote ? 'remote-content' : 'local-path', 'high', remote ? 'Picture loaded from the internet (can track who opens it)' : 'A picture linked from your computer', 'always', r.target, where)
        blank ||= 'unsaid-blank.png'
        retarget('/' + blank)
        setAttr(r.node, 'TargetMode', null)
        r.external = false
        r.part = blank
        embedded.add(r.id)
      } else if (r.type === 'externalLinkPath' || local) {
        const name = r.target.split(/[\\/]/).pop() || 'removed'
        if (name !== r.target && !remote) {
          add('local-path', 'local-path', 'high', 'A folder path on your computer', 'always', r.target, where)
          retarget(name)
        } else if (remote) add(`remote:${r.target}`, 'remote-content', 'medium', 'Link to a workbook on the internet', 'manual', r.target, where)
      } else if (remote) add(`remote:${r.target}`, 'remote-content', 'high', 'Loads something from the internet when opened', 'manual', `Remove the linked object: ${r.target}`, where)
    }
    if (removed.length) unlink(p, new Set(removed))
    const root = embedded.size ? xml(p) : undefined
    for (const n of root ? walk(root) : []) {
      const id = n.raw.includes(':link') ? attr(n, 'r:link') : undefined
      if (!id || !embedded.has(id)) continue
      if (attr(n, 'r:embed') !== undefined) setAttr(n, 'r:link', null)
      else setAttr(n, 'r:link', id, n.raw.match(/\s([\w.-]+:)link\s*=/)![1] + 'embed')
    }
  }

  /** Removes what points at relationships that are going away. */
  function unlink(part: string, ids: Set<string>): void {
    const root = xml(part)
    if (!root) return
    for (const n of walk(root)) {
      if (n.tag[0] === '#') continue
      for (const [k, v] of attrs(n)) {
        if (!(k.startsWith('r:') || k === 'o:relid') || !ids.has(v)) continue
        if (n.tag === 'x:pageSetup' || n.tag === 'a:blip') setAttr(n, k, null)
        else if (n.tag === 'w:hyperlink') n.unwrap = true
        else {
          let dead = n
          for (;;) {
            dead.dead = true
            const up: Node = dead.up!
            if (!/:(?:hyperlinks|custDataLst|ext|extLst)$/.test(up.tag) || elements(up).length) break
            dead = up
          }
        }
      }
    }
  }

  // ---- Word styles: hidden, white or tiny text can be inherited
  const styles = new Map<string, { base?: string; rPr?: Node; pPr?: Node }>()
  let defaultStyle: string | undefined, defaultRun: Node | undefined
  for (const p of typed('styles')) for (const s of walk(load(p)!)) {
    if (s.tag === 'w:rPrDefault') defaultRun = kid(s, 'w:rPr')
    if (s.tag !== 'w:style') continue
    const id = attr(s, 'w:styleId') ?? ''
    styles.set(id, { base: attr(kid(s, 'w:basedOn') ?? s, 'w:val'), rPr: kid(s, 'w:rPr'), pPr: kid(s, 'w:pPr') })
    if (attr(s, 'w:type') === 'paragraph' && yes(attr(s, 'w:default'))) defaultStyle = id
  }
  const inherited = (id: string | undefined, box: 'rPr' | 'pPr', tag: string) => {
    for (let i = 0; id && i < 20; i++) {
      const s = styles.get(id)
      const v = kid(s?.[box], tag)
      if (v) return v
      id = s?.base
    }
    return undefined
  }

  const paragraphs = new Map<Node | undefined, { style?: string; pageRef?: boolean; dark?: boolean }>()
  const enclosing = (n: Node) => {
    let q: Node | null = n.up
    for (let i = 0; q && q.tag !== 'w:p' && i < 8; i++) q = q.up
    return q ?? undefined
  }
  const paragraph = (p: Node | undefined) => {
    let info = paragraphs.get(p)
    if (!info) paragraphs.set(p, info = p?.tag === 'w:p' ? { style: attr(kid(kid(p, 'w:pPr'), 'w:pStyle') ?? p, 'w:val'), pageRef: all(p, 'w:instrText').some((i) => own(i).includes('PAGEREF')) } : {})
    return info
  }

  /** True when something behind the paragraph may not be white, so white text there proves nothing. */
  const darkBehind = (p: Node) => {
    const info = paragraph(p)
    if (info.dark !== undefined) return info.dark
    let dark = darkShading(kid(kid(p, 'w:pPr'), 'w:shd')) || darkShading(inherited(info.style ?? defaultStyle, 'pPr', 'w:shd'))
    for (let q: Node | null = p.up, i = 0; q && !dark && i < 40; q = q.up, i++) {
      if (q.tag === 'w:tc') dark = darkShading(kid(kid(q, 'w:tcPr'), 'w:shd'))
      else if (q.tag === 'w:tbl') dark = !!kid(kid(q, 'w:tblPr'), 'w:tblStyle') || darkShading(kid(kid(q, 'w:tblPr'), 'w:shd'))
      else if (q.tag === 'w:txbxContent') dark = true
      else if (q.tag === 'w:document') dark = !!kid(q, 'w:background')
    }
    return info.dark = dark
  }
  /** Collects text that is there but cannot be seen, one finding per place. */
  const unseen = (id: string, title: string, text: string, where: string) => {
    add(id, 'hidden-text', 'high', title, 'manual', '', where)
    const f = found.get(id)!
    if (f.evidence.length < 300) f.evidence = tidy(f.evidence + text)
  }

  // ---- per-part edits
  for (const p of parts) {
    const root = xml(p)
    if (!root || p === CONTENT_TYPES) continue
    const where = at(p)
    const deletedMarks = new Set<Node>(), hiddenRuns: Node[] = [], cells = new Set<Node>(), rows = new Set<Node>()
    let tracked = false, rsid = false
    const deleted = (n: Node, who: Node) => {
      const text = textOf(n) || [...walk(n)].filter((k) => k.tag === 'w:delText').map(own).join('')
      const by = attr(who, 'w:author')
      add(`deleted:${p}`, 'deleted-text', text ? 'high' : 'low', 'Deleted text still in the file', 'always', (text ? `“${text}”` : 'Removed content') + (by ? ` (deleted by ${by})` : ''), where)
    }
    const change = (n: Node, what: string) => {
      tracked = true
      add('tracked-changes', 'tracked-change', 'low', 'A record of who changed what', 'always', [what, attr(n, 'w:author')].filter(Boolean).join(' by '), where)
    }
    for (const n of walk(root)) {
      if (n.tag[0] === '#') continue
      if (n.raw.includes('rsid') && n.raw.search(RSID) >= 0) {
        n.raw = n.raw.replace(RSID, '')
        rsid = true
      }
      const up = n.up!
      switch (n.tag) {
        case 'w:rsids':
          n.dead = rsid = true
          break
        case 'w:docId': case '?:docId': case '?:revisionPtr':
          if (n.raw.match(/:docId|revisionPtr/)) {
            n.dead = true
            add('document-id', 'document-id', 'low', 'An ID that links copies of this file', 'always', attr(n, 'w:val') ?? attr(n, '?:val') ?? attr(n, 'documentId') ?? '')
          }
          break
        case 'w:del': case 'w:moveFrom':
          tracked = true
          if (up.tag === 'w:rPr' && up.up?.tag === 'w:pPr') {
            deletedMarks.add(up.up.up!)
            change(n, 'Removed line break')
          } else if (up.tag === 'w:trPr') {
            deleted(up.up!, n)
            up.up!.dead = true
          } else deleted(n, n)
          n.dead = true
          break
        case 'w:delText': case 'w:delInstrText':
          tracked = true
          deleted(n, n)
          n.dead = true
          break
        case 'w:ins': case 'w:moveTo':
          change(n, 'Added text')
          n.unwrap = true
          break
        case 'w:cellDel':
          tracked = true
          if (up.up?.tag === 'w:tc') {
            deleted(up.up, n)
            up.up.dead = true
            rows.add(up.up.up!)
          }
          n.dead = true
          break
        case 'w:cellIns': case 'w:cellMerge':
          change(n, 'Table change')
          n.dead = true
          break
        case 'w:commentRangeStart': case 'w:commentRangeEnd': case 'w:annotationRef':
          n.dead = true
          add('comment', 'comment', 'medium', 'Comments and who wrote them', 'always', '')
          break
        case 'w:commentReference':
          n.dead = true
          if (up.tag === 'w:r' && elements(up).every((k) => k.tag === 'w:rPr')) up.dead = true
          add('comment', 'comment', 'medium', 'Comments and who wrote them', 'always', '')
          break
        case 'w:dataBinding': case '?:dataBinding':
          n.dead = true // points into custom XML, which is removed
          break
        case 'w:mailMerge':
          add('mail-merge', 'connection', 'high', 'Mail merge data source', 'always', [...walk(n)].map((k) => attr(k, 'w:val') ?? '').join(' '))
          n.dead = true
          break
        case 'w:docVars':
          add('variables', 'variables', 'medium', 'Hidden document variables', 'always', all(n, 'w:docVar').map((v) => `${attr(v, 'w:name')}: ${attr(v, 'w:val')}`).join('; '))
          n.dead = true
          break
        case 'x15ac:absPath':
          add('local-path', 'local-path', 'high', 'A folder path on your computer', 'always', attr(n, 'url') ?? '')
          n.dead = true
          if (up.tag === 'mc:Choice' && !elements(up).length && up.up?.tag === 'mc:AlternateContent') up.up.dead = true
          break
        case 'x:fileSharing':
          add('author', 'author', 'high', 'Who wrote it', 'always', attr(n, 'userName') ?? 'File sharing settings')
          n.dead = true
          break
        case 'w:r': case 'm:r': {
          const props = kid(n, 'w:rPr')
          const vanish = kid(props, 'w:vanish'), web = kid(props, 'w:webHidden')
          if (on(vanish)) hiddenRuns.push(n)
          // Tables of contents mark their page numbers webHidden; those print normally.
          else if (on(web) && !(up.tag === 'w:hyperlink' && attr(up, 'w:anchor')?.startsWith('_Toc')) && !(up.tag === 'w:p' && paragraph(up).pageRef)) hiddenRuns.push(n)
          else {
            const text = textOf(n)
            if (!text) break
            const q = enclosing(n)
            const look = (tag: string) => kid(props, tag) ?? inherited(attr(kid(props, 'w:rStyle') ?? n, 'w:val'), 'rPr', tag) ?? inherited(paragraph(q).style ?? defaultStyle, 'rPr', tag) ?? kid(defaultRun, tag)
            const size = look('w:sz'), colour = look('w:color')
            if (on(look('w:vanish')) || on(kid(props, 'w:specVanish'))) unseen(`hidden-style:${p}`, 'Hidden text', text, `${where}: hidden by a style. Select all, turn off “Hidden” in Font settings, and delete it`)
            else if (size && +attr(size, 'w:val')! <= 4) unseen(`tiny:${p}`, 'Text too small to see', text, `${where}: select all, set a readable size and check it`)
            else if (colour && nearWhite(attr(colour, 'w:val')) && ['none', 'white', undefined].includes(attr(kid(props, 'w:highlight') ?? n, 'w:val')) && !darkShading(look('w:shd')) && !(q && darkBehind(q)))
              unseen(`white:${p}`, 'White text on a white page', text, `${where}: select all, set the colour to black and check it`)
          }
          break
        }
        case 'wp:docPr': case 'p:cNvPr': case 'x:cNvPr': case '?:cNvPr':
          if (yes(attr(n, 'hidden'))) {
            const shape = n.tag === 'wp:docPr' ? up : up.up
            add(`hidden-object:${p}`, 'hidden-object', 'medium', 'A hidden shape or picture', 'manual', [attr(n, 'name'), attr(n, 'descr'), textOf(shape ?? n, 150)].filter(Boolean).join(' '), `${where}: show it in the Selection pane and delete it`)
          }
          break
        case 'p:sld':
          if (attr(n, 'show') === '0' || attr(n, 'show') === 'false') add(`hidden-slide:${p}`, 'hidden-slide', 'high', 'A hidden slide', 'manual', textOf(n, 200) || where, `${where}: delete it if nobody should see it`)
          break
        default:
          if (n.tag.startsWith('w:') && /^w:(?:\w+Change|tblGridChange)$/.test(n.tag)) {
            change(n, 'Formatting change')
            n.dead = true
          } else if (/^w:(?:customXml(?:Ins|Del|MoveFrom|MoveTo)|move(?:From|To))Range(?:Start|End)$/.test(n.tag)) {
            change(n, 'Moved text')
            n.dead = true
          } else {
            const instr = n.tag === 'w:instrText' ? own(n) : n.tag === 'w:fldSimple' ? attr(n, 'w:instr') ?? '' : ''
            if (/^\s*(?:INCLUDEPICTURE|INCLUDETEXT|IMPORT|LINK|DDE|DDEAUTO)\b/i.test(instr))
              add(`field:${instr.trim()}`, 'remote-content', 'high', 'A field that fetches outside content', 'manual', instr, `${where}: select it and press Ctrl+Shift+F9 to turn it into plain content`)
          }
      }
    }
    if (rsid) add('rsid', 'rsid', 'low', 'Edit-session codes that link your documents', 'always', 'Revision save IDs')

    if (hiddenRuns.length) {
      // Only drop whole field-character runs when begin and end are both hidden.
      let balance = 0
      for (const r of hiddenRuns) for (const c of r.kids) if (c.tag === 'w:fldChar') balance += attr(c, 'w:fldCharType') === 'begin' ? 1 : attr(c, 'w:fldCharType') === 'end' ? -1 : 0
      for (const r of hiddenRuns) {
        const text = elements(r).filter((c) => c.tag !== 'w:rPr').map((c) => textOf(c)).join('')
        if (balance && kid(r, 'w:fldChar')) {
          for (const c of r.kids) if (c.tag !== 'w:rPr' && c.tag !== 'w:fldChar') c.dead = true
        } else r.dead = true
        // One finding per part; runs are glued as they read.
        const id = `hidden-text:${p}`
        add(id, 'hidden-text', 'high', 'Hidden text', 'always', '', where)
        const f = found.get(id)!
        if (f.evidence.length < 300) f.evidence = tidy(f.evidence + text)
      }
    }

    // A deleted paragraph mark joins the paragraph to the next one.
    for (const parent of new Set([...deletedMarks].map((m) => m.up!))) {
      let carry: Node[] = [], last: Node | undefined
      const flush = () => {
        if (carry.length && last) {
          last.dead = false
          last.kids = [...last.kids.filter((k) => k.tag === 'w:pPr'), ...carry]
          for (const k of carry) k.up = last
        }
        carry = []
      }
      for (const k of parent.kids) {
        if (k.dead) continue
        if (k.tag === 'w:p') {
          const body = k.kids.filter((c) => c.tag !== 'w:pPr' && !c.dead)
          if (deletedMarks.has(k) && !kid(kid(k, 'w:pPr'), 'w:sectPr')) {
            for (const c of body) carry.push(c)
            k.dead = true
            last = k
          } else if (carry.length) {
            k.kids = [...k.kids.filter((c) => c.tag === 'w:pPr'), ...carry, ...body]
            for (const c of carry) c.up = k
            carry = []
          }
        } else if (/^w:(?:tbl|sdt|sectPr|customXml)$/.test(k.tag)) flush()
      }
      flush()
    }
    if (tracked) {
      for (const row of rows) if (!kid(row, 'w:tc')) row.dead = true
      for (const n of walk(root)) {
        if (n.tag === 'w:tbl' && !kid(n, 'w:tr') && !kid(n, 'w:sdt')) n.dead = true
        else if (n.tag === 'w:tc') cells.add(n)
      }
      // Word refuses a table cell that does not end in a paragraph.
      for (const c of cells) {
        const lastKid = elements(c).pop()
        if (!lastKid || !/^w:(?:p|sdt|customXml|tcPr|tbl)$/.test(lastKid.tag) || lastKid.tag === 'w:tbl' || lastKid.tag === 'w:tcPr') c.kids.push(node('#o', `<${prefix(c)}p/>`, c, c.ns))
      }
    }
  }

  // ---- comment boxes drawn in Excel
  for (const p of parts) {
    if (!relsOf(p).some((r) => r.type === 'comments' || r.type === 'threadedComment')) continue
    for (const r of relsOf(p)) {
      if (r.type !== 'vmlDrawing' || !r.part) continue
      const root = load(r.part)!
      for (const s of all(root, 'v:shape')) if (all(s, 'xvml:ClientData').some((c) => attr(c, 'ObjectType') === 'Note')) s.dead = true
      if (![...walk(root)].some((n) => /^v:(?:shape|rect|oval|line|group|roundrect|polyline)$/.test(n.tag))) dropped.add(r.part)
    }
  }

  // ---- spreadsheets: shared strings, hidden sheets, rows and columns
  const sheets = typed('worksheet', 'chartsheet', 'dialogsheet', 'xlMacrosheet')
  const sst = typed('sharedStrings').flatMap((p) => all(load(p), 'x:si'))
  const used = new Map<number, string>()
  const column = (ref: string) => [...ref.match(/^[A-Z]{0,4}/)![0]].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0)
  const book = typed('styles').map((p) => load(p)!).find((r) => all(r, 'x:cellXfs').length)
  const list = (tag: string, item: string) => all(book, tag).flatMap((n) => n.kids.filter((k) => k.tag === item))
  const fonts = list('x:fonts', 'x:font'), fills = list('x:fills', 'x:fill'), formats = list('x:cellXfs', 'x:xf')
  const blankFormats = new Set(list('x:numFmts', 'x:numFmt').filter((n) => attr(n, 'formatCode') === ';;;').map((n) => attr(n, 'numFmtId')))
  const invisibleStyle = (index: string | undefined) => {
    const xf = formats[+(index ?? 0)]
    if (!xf) return false
    if (blankFormats.has(attr(xf, 'numFmtId'))) return true
    const colour = kid(fonts[+(attr(xf, 'fontId') ?? 0)], 'x:color')
    if (!colour || !(nearWhite(attr(colour, 'rgb')) || (attr(colour, 'theme') === '0' && !(+(attr(colour, 'tint') ?? 0) < -0.1)))) return false
    const pattern = kid(fills[+(attr(xf, 'fillId') ?? 0)], 'x:patternFill')
    const type = pattern && attr(pattern, 'patternType')
    return !type || type === 'none' || (type === 'solid' && nearWhite(attr(kid(pattern, 'x:fgColor') ?? pattern!, 'rgb')))
  }
  /** Headings that give a bare value its meaning: the top of its column and the cell to its left. */
  const siLabels = new Map<number, Set<string>>(), cellLabels = new Map<Node, string[]>()
  for (const p of sheets) {
    const root = load(p)!, name = sheetName.get(p) ?? p
    const cols = all(root, 'x:col').filter((c) => yes(attr(c, 'hidden')) || attr(c, 'width') === '0').map((c) => [+attr(c, 'min')!, +attr(c, 'max')!])
    const hidden = sheetState.get(p) === 'hidden' || sheetState.get(p) === 'veryHidden'
    const sample: string[] = [], hiddenRows: string[] = [], hiddenCols: string[] = []
    let rowHidden = false, rowNumber = '', left = ''
    const heads = new Map<number, string>(), faint: string[] = []
    for (const n of walk(root)) {
      if (n.tag === 'x:row') {
        rowHidden = yes(attr(n, 'hidden')) || attr(n, 'ht') === '0'
        left = ''
        rowNumber = attr(n, 'r') ?? ''
      }
      if (n.tag !== 'x:c') continue
      const t = attr(n, 't'), v = kid(n, 'x:v'), ref = attr(n, 'r') ?? ''
      let text = v ? own(v) : textOf(kid(n, 'x:is'), 80)
      if (t === 's' && v) {
        const i = +text
        if (!used.has(i)) used.set(i, `Sheet ${name}, cell ${ref}`)
        text = textOf(sst[i], 80)
      }
      if (!text) {
        left = ''
        continue
      }
      const col = column(ref), head = heads.get(col)
      const labels = [head, left].filter((l): l is string => !!l && l.length <= 40 && /\p{L}/u.test(l))
      if (head === undefined) heads.set(col, text)
      left = text
      if (labels.length) {
        if (t === 's' && v) {
          const i = +own(v)
          let set = siLabels.get(i)
          if (!set) siLabels.set(i, set = new Set())
          if (set.size < 4) for (const l of labels) set.add(l)
        } else cellLabels.set(n, labels)
      }
      if (faint.length < 20 && invisibleStyle(attr(n, 's'))) faint.push(`${ref}: ${text}`)
      if (hidden && sample.length < 20) sample.push(text)
      if (rowHidden && hiddenRows.length < 20) hiddenRows.push(`${rowNumber}: ${text}`)
      if (cols.length && cols.some(([a, b]) => column(ref) >= a && column(ref) <= b) && hiddenCols.length < 20) hiddenCols.push(`${ref}: ${text}`)
    }
    if (hidden) add(`hidden-sheet:${name}`, 'hidden-sheet', 'high', 'A hidden sheet', 'manual', `${name}: ${sample.join(', ') || '(no cell text)'}`, `Sheet ${name}: unhide it (right-click a sheet tab) and delete it`)
    if (hiddenRows.length) add(`hidden-rows:${name}`, 'hidden-rows', 'medium', 'Hidden rows', 'manual', hiddenRows.join(', '), `Sheet ${name}: unhide them and delete what should not be shared`)
    if (faint.length) add(`faint:${name}`, 'hidden-text', 'high', 'Cells formatted so nobody can see them', 'manual', faint.join(', '), `Sheet ${name}: set a visible colour and the General number format, then check them`)
    if (hiddenCols.length) add(`hidden-columns:${name}`, 'hidden-columns', 'medium', 'Hidden columns', 'manual', hiddenCols.join(', '), `Sheet ${name}: unhide them and delete what should not be shared`)
  }
  // Text no cell uses any more is left over from deleted cells. Positions must stay, so blank it.
  if (sheets.length) sst.forEach((si, i) => {
    const text = used.has(i) ? '' : textOf(si)
    if (!text) return
    add('unused-text', 'deleted-text', 'high', 'Deleted text still in the file', 'always', `“${text}”`, 'Removed cells')
    si.kids = [node('#o', `<${prefix(si)}t></${prefix(si)}t>`, si, si.ns)]
  })

  // ---- defined names that Excel does not list
  for (const p of typed('officeDocument')) for (const n of all(xml(p), 'x:definedName')) {
    const name = attr(n, 'name') ?? ''
    if (yes(attr(n, 'hidden')) && !name.startsWith('_xl')) add(`hidden-name:${name}`, 'hidden-name', 'medium', 'A hidden named value', 'manual', `${name} = ${own(n)}`, 'Excel does not show this name. Remove it with a macro or by rebuilding the workbook')
  }

  // ---- slides: off the page, too small, white on white, and layouts nobody uses
  const pageSize = typed('officeDocument').flatMap((p) => all(xml(p), 'p:sldSz')).map((n) => [+attr(n, 'cx')!, +attr(n, 'cy')!])[0]
  interface Box { x: number; y: number; r: number; b: number }
  const boxOf = (shape: Node): Box | undefined => {
    const holder = kid(shape, 'p:xfrm') ?? kid(kid(shape, 'p:spPr'), 'a:xfrm')
    const off = kid(holder, 'a:off'), size = kid(holder, 'a:ext')
    if (!off || !size) return undefined
    const x = +attr(off, 'x')!, y = +attr(off, 'y')!
    return { x, y, r: x + +attr(size, 'cx')!, b: y + +attr(size, 'cy')! }
  }
  const filled = (shape: Node) => !!kid(shape, 'p:style') || !!kid(shape, 'p:spPr')?.kids.some((k) => /^a:(?:solidFill|gradFill|blipFill|pattFill)$/.test(k.tag))
  const grouped = (n: Node) => {
    for (let q = n.up, i = 0; q && i < 20; q = q.up, i++) if (q.tag === 'p:grpSp') return true
    return false
  }
  const behind = new Map<string, { dark: boolean; boxes: Box[] }>()
  const backdrop = (part: string) => {
    let info = behind.get(part)
    if (info) return info
    behind.set(part, info = { dark: false, boxes: [] })
    for (const n of all(xml(part), 'p:bg')) {
      const colours = [...walk(n)].filter((k) => /^a:(?:srgbClr|schemeClr|gradFill|blipFill)$/.test(k.tag))
      if (!colours.every((k) => k.tag === 'a:srgbClr' ? nearWhite(attr(k, 'val')) : k.tag === 'a:schemeClr' && /^(?:bg1|lt1)$/.test(attr(k, 'val') ?? ''))) info.dark = true
    }
    for (const n of all(xml(part), 'p:clrMap')) if (attr(n, 'bg1')?.startsWith('dk')) info.dark = true
    for (const n of walk(xml(part) ?? node('#t', '', null, {}))) {
      if (n.tag !== 'p:pic' && n.tag !== 'p:graphicFrame' && !((n.tag === 'p:sp' || n.tag === 'p:cxnSp') && filled(n))) continue
      const box = boxOf(n)
      if (box) info.boxes.push(box)
      else if (n.tag === 'p:sp') info.dark = true
    }
    return info
  }
  const layoutOf = (part: string | undefined, type: string) => part ? relsOf(part).find((r) => r.type === type)?.part : undefined
  const usedLayouts = new Set(typed('slide').map((p) => layoutOf(p, 'slideLayout')))
  for (const p of typed('slideLayout')) {
    if (usedLayouts.has(p)) continue
    const text = all(xml(p), 'p:sp').filter((s) => !all(s, 'p:ph').length).map((s) => textOf(s)).join(' ').trim()
    if (text) add(`unused-layout:${p}`, 'hidden-text', 'medium', 'Text on a slide layout no slide uses', 'manual', text, 'View > Slide Master: delete the unused layout')
  }
  for (const p of typed('slide')) {
    const where = at(p)
    const layout = layoutOf(p, 'slideLayout'), chain = [p, layout, layoutOf(layout, 'slideMaster')].filter((x): x is string => !!x)
    for (const shape of walk(xml(p)!)) {
      if (!/^p:(?:sp|pic|graphicFrame)$/.test(shape.tag)) continue
      const box = grouped(shape) ? undefined : boxOf(shape)
      if (box && pageSize && (box.x >= pageSize[0] || box.y >= pageSize[1] || box.r <= 0 || box.b <= 0)) {
        const text = textOf(shape)
        if (text) unseen(`off-slide:${p}`, 'Text parked outside the slide', text, `${where}: zoom out and delete what sits beside the slide`)
        continue
      }
      let white = ''
      for (const r of all(shape, 'a:r')) {
        const props = kid(r, 'a:rPr'), text = textOf(r)
        if (!props || !text) continue
        const size = attr(props, 'sz'), colour = kid(kid(props, 'a:solidFill'), 'a:srgbClr')
        if (size && +size <= 200) unseen(`tiny:${p}`, 'Text too small to see', text, `${where}: make it readable and check it`)
        else if (colour && nearWhite(attr(colour, 'val'))) white += text
      }
      if (!white || shape.tag !== 'p:sp' || filled(shape) || !box) continue
      const covered = chain.some((c) => {
        const b = backdrop(c)
        return b.dark || b.boxes.length > 500 || b.boxes.some((o) => o.x < box.r && o.r > box.x && o.y < box.b && o.b > box.y)
      })
      if (!covered) unseen(`white:${p}`, 'White text on a white slide', white, `${where}: change its colour and check it`)
    }
  }

  // ---- table headings in Word and PowerPoint
  const paragraphLabels = new Map<Node, string[]>()
  for (const p of parts) {
    if (dropped.has(p)) continue
    for (const table of walk(xml(p) ?? node('#t', '', null, {}))) {
      if (table.tag !== 'w:tbl' && table.tag !== 'a:tbl') continue
      const x = table.tag[0]
      let heads: string[] | undefined
      for (const row of table.kids) {
        if (row.tag !== `${x}:tr`) continue
        const cellsInRow = row.kids.filter((c) => c.tag === `${x}:tc`)
        const texts = cellsInRow.map((c) => textOf(c, 60))
        cellsInRow.forEach((cell, i) => {
          const labels = [heads?.[i], texts[i - 1]].filter((l): l is string => !!l && l.length <= 40 && /\p{L}/u.test(l))
          if (labels.length) for (const q of x === 'w' ? cell.kids : kid(cell, 'a:txBody')?.kids ?? []) if (q.tag === `${x}:p`) paragraphLabels.set(q, labels)
        })
        heads ??= texts
      }
    }
  }

  // ---- footnotes nobody points at any more
  for (const [type, ref] of [['footnotes', 'w:footnoteReference'], ['endnotes', 'w:endnoteReference']]) {
    const notes = typed(type)
    if (!notes.length) continue
    const refs = new Set(parts.flatMap((p) => all(xml(p), ref)).map((n) => attr(n, 'w:id')))
    for (const p of notes) for (const n of all(load(p), type === 'footnotes' ? 'w:footnote' : 'w:endnote')) {
      if (attr(n, 'w:type') || refs.has(attr(n, 'w:id'))) continue
      const text = textOf(n)
      if (text) add('unused-note', 'deleted-text', 'high', 'Deleted text still in the file', 'always', `“${text}”`, 'Removed footnote')
      n.dead = true
    }
  }

  // ---- images and other binary files
  const binaryDone = new Map<string, Bytes>()
  const relDrop = () => {
    for (const p of ['', ...parts]) {
      if (dropped.has(p)) continue
      const rels = relsOf(p)
      const gone = new Set<string>()
      for (const r of rels) if (!r.node.dead && r.part && dropped.has(r.part)) {
        r.node.dead = true
        gone.add(r.id)
      }
      if (gone.size) unlink(p, gone)
      // Pictures, links and charts that nothing on the page uses (e.g. their text was deleted).
      const root = p && rels.some((r) => BY_ID.has(r.type)) ? xml(p) : undefined
      if (!root) continue
      const referenced = new Set<string>()
      for (const n of walk(root)) if (n.tag[0] !== '#') for (const [, v] of attrs(n)) referenced.add(v)
      let original: Set<string> | undefined
      for (const r of rels) {
        if (r.node.dead || !BY_ID.has(r.type) || referenced.has(r.id)) continue
        r.node.dead = true
        original ??= new Set(docs.get(p)!.text.match(/(["'])[^"'<>]{1,80}\1/g))
        if (!original.has(`"${r.id}"`) && !original.has(`'${r.id}'`)) add('unused-content', 'leftover', 'medium', 'Pictures or links no longer shown', 'always', r.target, at(p))
      }
    }
  }
  relDrop()

  const alive = reach()
  const groups: Group[] = []
  const make = (where: string, numeric?: boolean, labels?: string[]) => {
    const g: Group = { segs: [], where, numeric, labels }
    groups.push(g)
    return g
  }
  const textParts = new Map<string, string>()
  for (const p of parts) {
    if (dropped.has(p) || !alive.has(p) || isXml(p) || is(p, 'vbaProject', 'oleObject', 'package', 'control', 'font') || /vbaProject\.bin$|\.(odttf|fntdata)$|(^|\/)(embeddings|activeX)\//i.test(p)) continue
    const data = files.get(p)!
    if (isHtml(p) || startsLikeXml(p)) {
      const source = new TextDecoder().decode(data)
      textParts.set(p, source)
      make(at(p)).segs.push({ text: source, set: (s) => textParts.set(p, s) })
      if (is(p, 'aFChunk') || /data:[\w/+-]*;base64/.test(source)) add(`imported:${p}`, 'hidden-text', 'high', 'Content Word pulls in from a file inside', 'manual', source.replace(/<[^<>]*>/g, ' ').slice(0, 2000) || p, `${p}: open in Word, save again so it becomes normal text, and check it`)
      continue
    }
    let hits: Finding[]
    try {
      hits = await scanImage(data)
      if (hits.some((f) => f.fix === 'always' || (f.fix === 'choice' && !keep.has(`${p}:${f.id}`)))) binaryDone.set(p, await cleanImage(data))
    } catch {
      add(`unchecked:${p}`, 'unchecked-file', 'low', 'A file inside that could not be checked', 'manual', p, 'Replace it with a PNG or JPEG copy, or remove it')
      continue
    }
    for (const f of hits) found.set(`${p}:${f.id}`, { ...f, id: `${p}:${f.id}`, where: p, parts: new Set() })
  }

  // ---- visible text that looks sensitive
  const sstParts = new Set(typed('sharedStrings'))
  const sstIndex = new Map(sst.map((si, i) => [si, i]))
  for (const p of parts) {
    if (dropped.has(p) || !alive.has(p)) continue
    const root = xml(p)
    if (!root || /\.rels$/i.test(p)) continue
    const where = at(p)
    interface Ctx { group?: Group; instr?: Group; where: string; cell?: Node; numeric?: boolean }
    const stack: [Node, Ctx][] = [[root, { where }]]
    while (stack.length) {
      const [n, outer] = stack.pop()!
      if (n.dead || n.tag === '#t' || n.tag === '#c' || n.tag === '#o') continue
      let ctx = outer
      if (n.tag === 'w:p' || n.tag === 'a:p' || n.tag === 'x:si' || n.tag === 'x:is' || n.tag === 'x:rPh') {
        const place = sstParts.has(p) && n.tag === 'x:si' ? used.get(sstIndex.get(n)!) ?? where : outer.where
        const labels = n.tag === 'x:si' ? [...siLabels.get(sstIndex.get(n)!) ?? []] : n.tag === 'x:is' ? cellLabels.get(outer.cell!) : paragraphLabels.get(n)
        ctx = { ...outer, where: place, group: make(place, false, labels), instr: undefined }
      } else if (n.tag === 'x:c') {
        ctx = { ...outer, cell: n, where: `${where}, cell ${attr(n, 'r') ?? '?'}` }
      } else if (n.tag === 'c:numCache' || n.tag === 'c:numLit') ctx = { ...outer, numeric: true }

      if (ctx.group) {
        if ((n.tag === 'w:tab' || n.tag === 'w:br' || n.tag === 'w:cr' || n.tag === 'a:br' || n.tag === 'a:tab') && !/:(?:tabs|tabLst)$/.test(n.up!.tag)) ctx.group.segs.push({ text: ' ' })
        else if (n.tag === 'w:noBreakHyphen') ctx.group.segs.push({ text: '-' })
      }
      for (const [k, v] of n.raw.includes('=') ? attrs(n) : []) {
        if (v && isFree(n, k)) make(ctx.where).segs.push({ text: v, set: (s) => setAttr(n, k, s) })
      }
      const cellType = n.tag === 'x:v' && ctx.cell ? attr(ctx.cell, 't') ?? 'n' : ''
      if (TEXT.has(n.tag) && cellType !== 's') {
        const texts = n.kids.filter((k) => k.tag === '#t' || k.tag === '#c')
        const numeric = cellType === 'n' || (n.tag === 'c:v' && ctx.numeric)
        const write = (t: Node, s: string) => {
          t.tag = '#t'
          t.raw = enc(s)
          if (s !== s.trim() && !n.raw.includes('xml:space')) setAttr(n, 'xml:space', 'preserve')
        }
        if (FORMULA.has(n.tag)) {
          // Only quoted text inside a formula can be rewritten without breaking it.
          for (const t of texts) {
            const formula = content(t)
            const pieces = formula.split(/("(?:[^"]|"")*")/)
            for (let i = 1; i < pieces.length; i += 2) make(ctx.where).segs.push({ text: pieces[i].slice(1, -1), set: (s) => {
              pieces[i] = `"${s.replace(/"/g, '')}"`
              write(t, pieces.join(''))
            } })
          }
        } else if (numeric || /^[bed]$/.test(cellType)) {
          const text = own(n)
          const plain = numeric && /e/i.test(text) && Number.isSafeInteger(Number(text)) ? String(Number(text)) : text
          const cell = cellType ? ctx.cell! : undefined
          make(ctx.where, numeric, cell && cellLabels.get(cell)).segs.push({ text: plain, set: (s) => {
            if (!cell) return void (n.kids = [node('#t', '0', n, n.ns)])
            const formula = kid(cell, 'x:f')
            // A shared-formula master must stay; only its cached result goes.
            if (formula && attr(formula, 'ref') !== undefined) return void (n.dead = true)
            const x = prefix(cell)
            setAttr(cell, 't', 'inlineStr')
            cell.raw = cell.raw.replace(/\/>$/, '>')
            cell.kids = [node('#o', `<${x}is><${x}t>${enc(s)}</${x}t></${x}is>`, cell, cell.ns)]
          } })
        } else {
          const group = n.tag === 'w:instrText' ? (ctx.instr ?? make(ctx.where)) : ctx.group ?? make(ctx.where)
          if (n.tag === 'w:instrText' && ctx.group && !ctx.instr) {
            // Field instructions can be split over runs, separately from the paragraph's visible text.
            ctx.instr = outer.instr = group
          }
          for (const t of texts) group.segs.push({ text: content(t), set: (s) => write(t, s) })
        }
      }
      // Anything else that holds words (SmartArt, newer chart types, drawing text boxes). Bare numbers are geometry.
      if (!TEXT.has(n.tag)) for (const t of n.kids) {
        if ((t.tag !== '#t' && t.tag !== '#c') || !/[\p{L}@]/u.test(content(t))) continue
        make(ctx.where).segs.push({ text: content(t), set: (s) => {
          t.tag = '#t'
          t.raw = enc(s)
        } })
      }
      // Instruction groups are shared along a paragraph, so the context object is passed on, not copied.
      for (let i = n.kids.length - 1; i >= 0; i--) stack.push([n.kids[i], ctx])
    }
  }
  for (const p of ['', ...parts]) {
    if (dropped.has(p)) continue
    for (const r of relsOf(p)) {
      if (!r.external || r.node.dead || r.type !== 'hyperlink') continue
      let text = r.target
      try { text = decodeURIComponent(text) } catch { /* keep as written */ }
      make(`${at(p)}, link`).segs.push({ text, set: () => setAttr(r.node, 'Target', 'about:blank') })
    }
  }

  const values = new Map<string, { m: Match; value: string }>()
  const idOf = (m: Match) => `${m.kind}:${m.value}`
  const memo = new Map<string, Match[]>()
  for (const g of groups) {
    const text = g.segs.map((s) => s.text).join('')
    let ms = memo.get(text)
    if (!ms) memo.set(text, ms = findAll(text, words))
    g.matches = g.numeric ? ms.filter((m) => NUMERIC_KINDS.has(m.kind) && (m.kind === 'word' || (m.start === 0 && m.end === text.length))) : ms
    if (g.labels && /[\p{L}\p{N}]/u.test(text)) for (const label of g.labels) {
      const lead = label.replace(/[\s:]+$/, '') + ': '
      for (const m of findAll(lead + text, words)) {
        const start = m.start - lead.length, end = m.end - lead.length
        if (start < 0 || (g.numeric && (start || end !== text.length)) || g.matches.some((h) => start < h.end && end > h.start)) continue
        g.matches = [...g.matches, { ...m, start, end }]
      }
    }
    for (const m of g.matches) if (m.kind !== 'invisible-text') values.set(text.slice(m.start, m.end), { m, value: text.slice(m.start, m.end) })
  }
  const patterns = [...values.keys()]
  const search = matcher(patterns)
  const seen = new Map<string, { m: Match; first: string; count: number }>()
  for (const g of groups) {
    const text = g.segs.map((s) => s.text).join('')
    const hits = [...g.matches!]
    const have = new Set(hits.map((h) => `${h.start},${h.end}`))
    search(text, (start, i) => {
      const { m, value } = values.get(patterns[i])!
      const end = start + value.length
      // A number cell must be exactly the value, not merely contain it.
      if (g.numeric && m.kind !== 'word' && (start || end !== text.length)) return
      if (!have.has(`${start},${end}`)) hits.push({ ...m, start, end })
    })
    if (!hits.length) continue
    hits.sort((a, b) => a.start - b.start || b.end - a.end)
    let covered = 0
    for (const h of hits) {
      if (h.end <= covered) continue
      covered = h.end
      const s = seen.get(idOf(h))
      if (s) s.count++
      else seen.set(idOf(h), { m: h, first: g.where, count: 1 })
    }
    const ranges: { start: number; end: number; with: string }[] = []
    for (const h of hits) {
      if (keep.has(idOf(h))) continue
      const last = ranges[ranges.length - 1]
      if (last && h.start < last.end) last.end = Math.max(last.end, h.end)
      else ranges.push({ start: h.start, end: h.end, with: h.kind === 'invisible-text' ? '' : replacement(h.kind, h.value) })
    }
    if (!ranges.length) continue
    let offset = 0, r = 0
    for (const seg of g.segs) {
      const from = offset, to = offset += seg.text.length
      while (r < ranges.length && ranges[r].end <= from) r++
      if (!seg.set || r >= ranges.length || ranges[r].start >= to) continue
      let out = '', cursor = from
      for (let i = r; i < ranges.length && ranges[i].start < to; i++) {
        const { start, end } = ranges[i]
        if (start >= from) out += seg.text.slice(cursor - from, start - from) + ranges[i].with
        cursor = Math.min(end, to)
      }
      seg.set(out + seg.text.slice(cursor - from))
    }
  }
  for (const [id, { m, first, count }] of seen) {
    add(id, m.kind, m.severity, m.title, 'choice', m.value, count > 1 ? `${first} and ${count - 1} more` : first)
  }

  // ---- safety net: search everything that will be written, whatever the lists above know about
  const leaked = [...values].filter(([, { m }]) => !keep.has(idOf(m)))
  const leakSearch = matcher(leaked.map(([v]) => v))
  const wordRes = words.filter((w) => w.trim()).map((w) => new RegExp(escapeRe(w.trim()).replace(/\s+/g, '\\s+'), 'giu'))
  const scrub = (s: string) => {
    const hits: { start: number; end: number; m: Match }[] = []
    leakSearch(s, (start, i) => {
      const end = start + leaked[i][0].length
      // A number that is only part of a longer number (a size, a position) is not the value.
      const inside = (/\d/.test(s[start]) && /\d/.test(s[start - 1] ?? '')) || (/\d/.test(s[end - 1]) && /\d/.test(s[end] ?? ''))
      if (!inside) hits.push({ start, end, m: leaked[i][1].m })
    })
    for (const re of wordRes) for (const x of s.matchAll(re)) {
      const m: Match = { start: x.index, end: x.index + x[0].length, kind: 'word', severity: 'high', title: 'Your own word', value: x[0] }
      if (!keep.has(idOf(m))) hits.push({ start: m.start, end: m.end, m })
    }
    return hits.sort((a, b) => a.start - b.start || b.end - a.end)
  }
  const stuck = (m: Match, place: string) => add(`in-name:${idOf(m)}:${place}`, m.kind, m.severity, m.title, 'manual', m.value, `In ${place}. Changing it here could break the file, so rename or delete it yourself`)
  const rewrite = (s: string, hits: ReturnType<typeof scrub>, where: string) => {
    let out = '', cursor = 0
    for (const { start, end, m } of hits) {
      if (!found.has(idOf(m))) add(idOf(m), m.kind, m.severity, m.title, 'choice', m.value, where)
      if (start >= cursor) out += s.slice(cursor, start) + replacement(m.kind, m.value)
      cursor = Math.max(cursor, end)
    }
    return out + s.slice(cursor)
  }
  for (const [name, doc] of docs) {
    if (!files.has(name) || dropped.has(name) || (!alive.has(name) && !keepNames.has(name))) continue
    const rels = /\.rels$/i.test(name)
    for (const n of walk(doc.root)) {
      if (n.tag === '#t' || n.tag === '#c' || (n.tag === '#o' && n.raw.startsWith('<!--'))) {
        const text = n.tag === '#o' ? n.raw : content(n)
        let hits = scrub(text)
        if (!hits.length) continue
        // Bare numbers outside cells are sizes and positions; short matches there mean nothing.
        const bare = /^[\s\d.,eE+-]*$/.test(text)
        if (bare) hits = hits.filter((h) => h.end - h.start >= 6)
        if (bare || FORMULA.has(n.up!.tag)) for (const h of hits) stuck(h.m, FORMULA.has(n.up!.tag) ? `a formula (${at(name)})` : at(name))
        else {
          const next = rewrite(text, hits, at(name))
          n.raw = n.tag === '#o' ? next : enc(next)
          if (n.tag === '#c') n.tag = '#t'
        }
        continue
      }
      if (n.tag[0] === '#') continue
      for (const [k, v] of attrs(n)) {
        if ((k === 'xmlns' || k.startsWith('xmlns:')) && STANDARD_NS.test(v)) continue
        if ((n.tag === 'rel:Relationship' && k !== 'Target') || n.tag.startsWith('ct:') || /(?:^|:)(?:Ignorable|uri)$/.test(k)) continue
        if (rels && attr(n, 'TargetMode') !== 'External') continue
        const referenced = REFERENCED[`${n.tag} ${k}`] ?? (n.tag === 'w:name' && n.up!.tag === 'w:style' ? 'a style name' : undefined)
        const hits = scrub(v)
        // Detected values in a name are reported even when they appear nowhere else.
        if (referenced) for (const m of findAll(v, words)) if (m.kind !== 'invisible-text' && !keep.has(idOf(m))) stuck(m, `${referenced} (${at(name)})`)
        if (!hits.length) continue
        if (rels) setAttr(n, 'Target', 'about:blank')
        else if (isFree(n, k)) setAttr(n, k, rewrite(v, hits, at(name)))
        else for (const h of hits) stuck(h.m, `${referenced ?? `a setting called ${k}`} (${at(name)})`)
      }
    }
  }
  for (const name of files.keys()) {
    if (name === CONTENT_TYPES || dropped.has(name) || !alive.has(name)) continue
    for (const h of scrub(name)) stuck(h.m, `the name of a file inside (${name})`)
  }

  // A link changed above can no longer be unused; dropped parts lose their rels, types and files.
  const final = reach()
  for (const [p, source] of textParts) if (source !== new TextDecoder().decode(files.get(p)!)) binaryDone.set(p, new TextEncoder().encode(source))
  const out = new Map<string, Uint8Array>()
  const gone = new Set([...files.keys()].filter((n) => {
    if (n === CONTENT_TYPES || n === '_rels/.rels') return false
    if (dropped.has(n)) return true
    return /(^|\/)_rels\/[^/]*\.rels$/i.test(n) ? false : !final.has(n)
  }))
  for (const n of gone) {
    const rels = byLower.get(relsName(n).toLowerCase())
    if (rels) gone.add(rels)
  }
  for (const n of files.keys()) if (/\.rels$/i.test(n) && n !== '_rels/.rels' && !keepNames.has(n)) gone.add(n)
  for (const n of walk(types)) if (n.tag === 'ct:Override' && gone.has(byLower.get((attr(n, 'PartName') ?? '').slice(1).toLowerCase()) ?? '')) n.dead = true
  if (blank && final.has(blank)) {
    const top = elements(types)[0]
    const x = prefix(top)
    if (!defaults.has('png')) top.kids.unshift(node('#o', `<${x}Default Extension="png" ContentType="image/png"/>`, top, top.ns))
  }
  for (const [name, data] of files) {
    if (gone.has(name)) continue
    const doc = docs.get(name)
    const text = doc && serialize(doc.root)
    out.set(name, binaryDone.get(name) ?? (doc && text !== doc.text ? new TextEncoder().encode(text) : data))
  }
  if (blank && final.has(blank)) out.set(blank, Uint8Array.from(atob(BLANK_PNG), (c) => c.charCodeAt(0)))

  const order = { high: 0, medium: 1, low: 2 }
  const findings: Finding[] = [...found.values()].map(({ parts: _, ...f }) => f).sort((a, b) => order[a.severity] - order[b.severity])
  return { findings, out }
}

async function safely<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work()
  } catch (e) {
    // Our own messages are plain Errors; anything else is a crash on input we did not expect.
    if (e instanceof Error && e.constructor === Error) throw e
    throw new Error('This file is damaged and could not be read.', { cause: e })
  }
}

const block: Replace = (_, value) => '█'.repeat(Math.min(value.length, 12))

export const scanOffice = (bytes: Bytes, words: readonly string[] = []): Promise<Finding[]> =>
  safely(async () => (await run(bytes, words, new Set(), block)).findings)

export const cleanOffice = (bytes: Bytes, keep: ReadonlySet<string>, words: readonly string[] = [], replacement: Replace = block): Promise<Bytes> =>
  safely(async () => writeZip((await run(bytes, words, keep, replacement)).out))
