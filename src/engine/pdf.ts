import * as pdfjs from 'pdfjs-dist'
import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist'
import type { TextItem } from 'pdfjs-dist/types/src/display/api'
import type { Box, Bytes, Finding, Severity } from './types.ts'
import { burn, FAINT, findOnPages, newCanvas, overlaps, toBlob, wipe, wordRuns, type Run } from './page.ts'
import { ocr } from './ocr.ts'
import { scanCodes, type Preview } from './picture.ts'
import { writePdf, type PdfPage } from './pdf-write.ts'

const vendor = (p: string) => new URL(`vendor/${p}`, document.baseURI).href
pdfjs.GlobalWorkerOptions.workerSrc = vendor('pdfjs/pdf.worker.min.mjs')

const MAX_PAGES = 300

async function open(bytes: Uint8Array): Promise<PDFDocumentProxy> {
  try {
    // pdf.js takes ownership of the buffer it is given.
    return await pdfjs.getDocument({
      data: bytes.slice(), cMapUrl: vendor('pdfjs/cmaps/'), standardFontDataUrl: vendor('pdfjs/standard_fonts/'),
      wasmUrl: vendor('pdfjs/wasm/'), iccUrl: vendor('pdfjs/iccs/'), stopAtErrors: false,
    }).promise
  } catch (e) {
    if ((e as Error).name === 'PasswordException') throw new Error('This PDF is locked. Open it with its password, save an unlocked copy and add that.')
    throw new Error('This PDF is damaged and can’t be opened.')
  }
}

async function render(page: PDFPageProxy, dpi: number) {
  const base = page.getViewport({ scale: 1 })
  const scale = Math.min(dpi / 72, Math.sqrt(12_000_000 / (base.width * base.height)))
  const viewport = page.getViewport({ scale })
  const ctx = newCanvas(viewport.width, viewport.height)
  await page.render({ canvas: ctx.canvas, viewport, background: '#fff', annotationMode: pdfjs.AnnotationMode.ENABLE }).promise
  return { ctx, viewport }
}

const isText = (i: unknown): i is TextItem => typeof (i as TextItem).str === 'string'

/** True when the pixels where a word should be are all one colour: covered, painted white, or never drawn. */
function blank(px: ImageData, b: Box): boolean {
  const x0 = Math.floor((b.x + b.w * 0.08) * px.width), x1 = Math.ceil((b.x + b.w * 0.92) * px.width)
  const y0 = Math.floor((b.y + b.h * 0.1) * px.height), y1 = Math.ceil((b.y + b.h * 0.9) * px.height)
  if (x1 <= 0 || y1 <= 0 || x0 >= px.width || y0 >= px.height) return true
  const lo = [255, 255, 255], hi = [0, 0, 0]
  for (let y = Math.max(0, y0); y < Math.min(px.height, y1); y++)
    for (let x = Math.max(0, x0); x < Math.min(px.width, x1); x++)
      for (let c = 0; c < 3; c++) {
        const v = px.data[(y * px.width + x) * 4 + c]
        if (v < lo[c]) lo[c] = v
        if (v > hi[c]) hi[c] = v
        if (hi[c] - lo[c] > FAINT) return false
      }
  return true
}

const text = (s: unknown) => String(s ?? '').replace(/[\0-\x08\x0b-\x1f\x7f]/g, '').trim().slice(0, 300)

async function properties(doc: PDFDocumentProxy, bytes: Bytes): Promise<Finding[]> {
  const out: Finding[] = []
  const add = (id: string, severity: Severity, title: string, evidence: unknown, where?: string) => {
    const e = text(evidence)
    if (e) out.push({ id: `pdf-${id}`, kind: id, severity, title, evidence: e, where, fix: 'always' })
  }
  const { info, metadata } = await doc.getMetadata().catch(() => ({ info: {}, metadata: null }))
  const i = info as Record<string, any>
  add('author', 'high', 'Who wrote it', i.Author)
  add('title', 'low', 'Title in the file properties', i.Title)
  add('subject', 'low', 'Subject in the file properties', i.Subject)
  add('keywords', 'low', 'Keywords in the file properties', i.Keywords)
  add('software', 'low', 'What it was made with', [i.Creator, i.Producer].filter(Boolean).join(', '))
  const date = (d: unknown) => { const m = /(\d{4})(\d\d)(\d\d)(\d\d)?(\d\d)?/.exec(String(d ?? '')); return m ? `${m[1]}-${m[2]}-${m[3]}${m[4] ? ` ${m[4]}:${m[5] ?? '00'}` : ''}` : d }
  add('created', 'low', 'When it was made and last changed', [i.CreationDate, i.ModDate].filter(Boolean).map(date).join(', '))
  add('custom', 'medium', 'Extra file properties', Object.entries(i.Custom ?? {}).map(([k, v]) => `${k}: ${v}`).join('; '))
  // Parsed XMP is only a convenience; the raw packet is what leaks.
  if (metadata) add('xmp', 'low', 'A second set of properties (XMP)', [...(metadata as any)].map(([k, v]: [string, unknown]) => `${k}: ${v}`).join('; ') || 'Present')
  const files = (await doc.getAttachments().catch(() => null)) as Map<string, any> | Record<string, any> | null
  const names = files instanceof Map ? [...files.values()].map((f) => f.filename) : Object.values(files ?? {}).map((f) => f.filename)
  if (names.length) add('attachment', 'high', 'Files attached inside the PDF', names.join(', '))
  if (await doc.getJSActions().catch(() => null)) add('script', 'medium', 'A script that runs when opened', 'JavaScript in the document')

  // Every "save" may append to a PDF and leave the previous version in place, whole and recoverable.
  const raw = new TextDecoder('latin1').decode(bytes)
  const ends = [...raw.matchAll(/startxref\s+(\d+)\s+%%EOF/g)].filter((m) => m[1] !== '0').map((m) => m.index + m[0].length)
  if (ends.length > 1) {
    let was = ''
    try {
      const old = await open(bytes.subarray(0, ends[ends.length - 2]))
      const now = new Set((await lines(doc)).map((l) => l.trim()))
      was = (await lines(old)).filter((l) => l.trim() && !now.has(l.trim())).join(' / ')
      await old.loadingTask.destroy()
    } catch { /* that version can't be read on its own; it is still in there */ }
    add('old-version', was ? 'high' : 'medium', 'An earlier version is still inside', was ? `It used to say: ${was}` : `${ends.length - 1} earlier save${ends.length > 2 ? 's' : ''} in the file`)
  }
  return out
}

async function lines(doc: PDFDocumentProxy): Promise<string[]> {
  const out: string[] = []
  for (let n = 1; n <= Math.min(doc.numPages, 50); n++) {
    const { items } = await (await doc.getPage(n)).getTextContent()
    out.push(...items.filter(isText).map((i) => i.str + (i.hasEOL ? '\n' : '')).join('').split('\n'))
  }
  return out
}

const measure = newMeasure()
function newMeasure() {
  let ctx: CanvasRenderingContext2D | undefined
  return (s: string, font: string) => {
    ctx ??= newCanvas(1, 1)
    ctx.font = font
    return ctx.measureText(s).width
  }
}

export interface PdfScan { findings: Finding[]; pages: Preview[] }

/** `trustLayer`: the page's words came from its own pixels, so reading the pixels again adds nothing. */
export async function scanPdf(bytes: Bytes, words: readonly string[], onPage: (done: number, of: number) => void, trustLayer = false): Promise<PdfScan> {
  const doc = await open(bytes)
  try {
    if (doc.numPages > MAX_PAGES) throw new Error(`This PDF has ${doc.numPages} pages. Split it into parts of up to ${MAX_PAGES}.`)
    const findings = await properties(doc, bytes), pages: Preview[] = [], runs: Run[][] = [], read: Run[][] = []
    for (let n = 0; n < doc.numPages; n++) {
      onPage(n, doc.numPages)
      const page = await doc.getPage(n + 1)
      const { ctx, viewport } = await render(page, 150)
      const { width: W, height: H } = ctx.canvas
      const px = ctx.getImageData(0, 0, W, H)
      const visible: Run[] = [], covered: { s: string; box: Box }[] = []
      const { items, styles } = await page.getTextContent({ includeMarkedContent: false })
      for (const item of items) {
        if (!isText(item) || !item.str) { if (isText(item) && item.hasEOL && visible.length) visible[visible.length - 1].sep = '\n'; continue }
        const [a, b, c, d, e, f] = pdfjs.Util.transform(viewport.transform, item.transform)
        const along = Math.hypot(a, b) || 1, up = Math.hypot(c, d) || 1
        const vertical = styles[item.fontName]?.vertical, whole = item.dir !== 'ltr' || vertical
        const len = item.width * viewport.scale, deep = item.height * viewport.scale, tall = up
        const font = `100px "${item.fontName}", ${styles[item.fontName]?.fontFamily ?? 'sans-serif'}`
        const extra = len - (measure(item.str, font) * along) / 100
        // Where letter i starts. The file only gives the total length, so when that isn't the natural one, try the usual reasons
        // (stretched, justified, letter-spaced) and believe one only if the page is blank where it puts the spaces.
        const natural = (i: number) => (measure(item.str.slice(0, i), font) * along) / 100
        const share = (count: (s: string) => number) => (i: number) => natural(i) + (count(item.str.slice(0, i)) / (count(item.str) || 1)) * extra
        const models = [(i: number) => (natural(i) / (natural(item.str.length) || 1)) * len, share((s) => s.split(' ').length - 1), share((s) => s.length)]
        const gaps = [...item.str.matchAll(/(?<=\S) (?=\S)/g)].map((m) => m.index)
        const model = Math.abs(extra) < 0.015 * len ? models[0] : gaps.length > 1 ? models.find((at) => gaps.every((i) => blank(px, area(at(i), at(i + 1))))) : undefined
        // Otherwise cover every place it could be.
        const low = model ?? ((i: number) => natural(i) + Math.min(0, extra)), high = model ?? ((i: number) => natural(i) + Math.max(0, extra))
        function area(s: number, t: number): Box {
          const xs: number[] = [], ys: number[] = []
          for (const p of [s, t]) for (const q of vertical ? [-tall, tall] : [-0.25 * tall, tall]) { xs.push(e + (a / along) * p + (c / up) * q); ys.push(f + (b / along) * p + (d / up) * q) }
          if (vertical) { xs.push(e - tall, e + tall); ys.push(f, f + deep) }
          const x = Math.min(...xs), y = Math.min(...ys)
          return { page: n, x: x / W, y: y / H, w: (Math.max(...xs) - x) / W, h: (Math.max(...ys) - y) / H }
        }
        const box = (from: number, to: number) => (whole ? area(0, len) : area(Math.max(0, low(from)), Math.min(len, high(to))))
        // Word by word, because a black bar usually covers only part of a line.
        let shown = ''
        for (const part of item.str.split(/(\s+)/)) {
          const from = shown.length
          shown += part
          if (/[\p{L}\p{N}]/u.test(part)) {
            const at = box(from, from + part.length)
            if (blank(px, at)) covered.push({ s: part, box: at })
          }
        }
        visible.push({ text: item.str, sep: item.hasEOL ? '\n' : '', box })
      }
      if (covered.length) {
        const s = covered.map((x) => x.s).join(covered.every((x) => x.s.length === 1) ? '' : ' ')
        findings.push({ id: `pdf-covered-${n}`, kind: 'covered-text', severity: s.length > 2 ? 'high' : 'low', title: 'Text you can’t see but anyone can copy', evidence: text(s), where: `Page ${n + 1}`, fix: 'always', boxes: covered.map((x) => x.box), under: covered.map((x) => x.s) })
      }
      const notes = (await page.getAnnotations().catch(() => [])).map((x: any) => [x.titleObj?.str, x.contentsObj?.str].filter(Boolean).join(': ')).filter(Boolean)
      if (notes.length) findings.push({ id: `pdf-notes-${n}`, kind: 'comment', severity: 'high', title: 'Comments', evidence: text(notes.join(' / ')), where: `Page ${n + 1}`, fix: 'always' })

      // The text layer can't be trusted to match the page: form fields, outlined letters and pictures aren't in it. So read the page too.
      if (!trustLayer) {
        read[n] = wordRuns(await ocr(ctx.canvas, n))
        findings.push(...(await scanCodes(ctx.canvas, n)).map((f) => ({ ...f, where: `Page ${n + 1}` })))
      }
      runs.push(visible)
      pages.push({ url: URL.createObjectURL(await toBlob(ctx.canvas, 'image/jpeg', 0.85)), width: W, height: H })
      ctx.canvas.width = 0
      page.cleanup()
    }
    onPage(doc.numPages, doc.numPages)
    const typed = findOnPages(runs, words), known = typed.flatMap((f) => f.boxes!)
    const seen = findOnPages(read, words).filter((f) => !typed.some((t) => t.id === f.id) && !f.boxes!.every((b) => known.some((k) => overlaps(k, b))))
    return { findings: [...findings, ...typed, ...seen], pages }
  } finally {
    await doc.loadingTask.destroy()
  }
}

/**
 * Builds a new PDF from pictures of the pages with the boxes painted in. Nothing of the original file is carried over,
 * and the searchable words are read back from the finished picture, so they can only contain what is still visible.
 */
export async function cleanPdf(bytes: Bytes, boxes: readonly Box[], faint: readonly Box[], searchable: boolean, onPage: (done: number, of: number) => void): Promise<Bytes> {
  const doc = await open(bytes)
  try {
    const out: PdfPage[] = []
    for (let n = 0; n < doc.numPages; n++) {
      onPage(n, doc.numPages)
      const page = await doc.getPage(n + 1)
      const { ctx } = await render(page, 200)
      wipe(ctx, faint, n)
      burn(ctx, boxes, n)
      const { width: W, height: H } = ctx.canvas, size = page.getViewport({ scale: 1 })
      const words = searchable ? (await ocr(ctx.canvas, n)).map(({ text, box: b }) => ({ text, x: b.x * size.width, y: b.y * size.height, w: b.w * size.width, h: b.h * size.height, em: measure(text, '100px Helvetica, Arial') / 100 })) : []
      const jpeg = new Uint8Array(await (await toBlob(ctx.canvas, 'image/jpeg', 0.88)).arrayBuffer())
      out.push({ jpeg, pxWidth: W, pxHeight: H, width: size.width, height: size.height, words })
      ctx.canvas.width = 0
      page.cleanup()
    }
    onPage(doc.numPages, doc.numPages)
    return writePdf(out)
  } finally {
    await doc.loadingTask.destroy()
  }
}
