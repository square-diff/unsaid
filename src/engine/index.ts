import type { Box, Bytes, Finding } from './types.ts'
import { sniff, type Format } from './sniff.ts'
import { decodeText, scanText, cleanText } from './text.ts'
import { overlaps } from './page.ts'
import { cleanPicture, decode, scanPicture, scanPixels, type Preview } from './picture.ts'

export type { Box, Finding, Preview, Format }

export interface Report { format: Format; mime: string; findings: Finding[]; pages: Preview[]; text?: string; notes: string[] }
export interface Choices { keep: ReadonlySet<string>; boxes: readonly Box[]; searchable: boolean; words: readonly string[] }
export type Progress = (done: number, of: number) => void

const quiet: Progress = () => {}
const MAX_SIZE = 1024 ** 3

const imageMime = (b: Bytes) => (b[0] === 0xff ? 'image/jpeg' : b[0] === 0x89 ? 'image/png' : b[0] === 0x47 ? 'image/gif' : 'image/webp')
const brand = (b: Bytes) => new TextDecoder('latin1').decode(b.subarray(8, 12))
const isStill = (b: Bytes) => /^(?:hei|hev|mif1|msf1|avi)/.test(brand(b))

/** A big spreadsheet takes seconds, so it is read off the main thread. */
function office<T>(job: { bytes: Bytes; words: readonly string[]; keep?: Set<string> }): Promise<T> {
  const w = new Worker(new URL('./office.worker.ts', import.meta.url), { type: 'module' })
  return new Promise<T>((ok, no) => {
    w.onmessage = ({ data }) => (data.error === undefined ? ok(data.result) : no(new Error(data.error)))
    w.onerror = () => no(new Error('This document couldn’t be read.'))
    w.postMessage({ ...job, words: [...job.words] })
  }).finally(() => w.terminate())
}

export async function scan(bytes: Bytes, type: string, words: readonly string[], onProgress = quiet, trustLayer = false): Promise<Report> {
  if (bytes.length > MAX_SIZE) throw new Error('This file is over 1 GB, which is more than a browser tab can hold.')
  const format = sniff(bytes)
  if (format === 'image') {
    const mime = imageMime(bytes), r = await scanPicture(bytes, words)
    const head = new TextDecoder('latin1').decode(bytes.subarray(0, 65536))
    const notes = mime === 'image/gif' || /acTL.{4,}IDAT/s.test(head) || /ANIM/.test(head) && mime === 'image/webp' ? ['Only the first frame was read. If it moves, look at the rest yourself. Covering something saves a still picture.'] : []
    return { format, mime, ...r, notes: [...notes, 'Faces and places in the picture aren’t recognised. Draw a box over anything you want covered.'] }
  }
  if (format === 'bmff') {
    const { scanBmff } = await import('./bmff.ts')
    const findings = await scanBmff(bytes)
    if (!isStill(bytes)) return { format, mime: type || 'video/mp4', findings, pages: [], notes: ['What you see and hear in the recording isn’t checked, only the data hidden around it.'] }
    const mime = brand(bytes).startsWith('avi') ? 'image/avif' : 'image/heic'
    const img = await decode(bytes, mime).catch(() => null)
    if (!img) return { format, mime, findings, pages: [], notes: ['This browser can’t show HEIC pictures, so text inside the picture wasn’t checked. Safari can, or save it as JPEG first.'] }
    findings.push(...(await scanPixels(img, words)))
    const pages = [{ url: URL.createObjectURL(new Blob([bytes], { type: mime })), width: img.width, height: img.height }]
    img.close()
    return { format, mime, findings, pages, notes: ['Covering something saves the picture as PNG.'] }
  }
  if (format === 'pdf') {
    const { scanPdf } = await import('./pdf.ts')
    return { format, mime: 'application/pdf', ...(await scanPdf(bytes, words, onProgress, trustLayer)), notes: ['The clean copy is rebuilt from pictures of the pages: links and form fields stop working.'] }
  }
  if (format === 'office') {
    return { format, mime: type || 'application/octet-stream', findings: await office<Finding[]>({ bytes, words }), pages: [], notes: ['Text inside pictures in the document isn’t read.'] }
  }
  return { format, mime: 'text/plain', findings: await scanText(bytes, words), pages: [], text: decodeText(bytes).text, notes: [] }
}

export interface Cleaned { bytes: Bytes; mime: string; /** What a second, independent look at the result still finds. */ left: Finding[]; pages: Preview[] }

export async function clean(bytes: Bytes, report: Report, c: Choices, onProgress = quiet): Promise<Cleaned> {
  const chosen = report.findings.filter((f) => f.fix === 'choice' && !c.keep.has(f.id))
  const kept = report.findings.filter((f) => f.fix === 'choice' && c.keep.has(f.id))
  const boxes = [...chosen.flatMap((f) => f.boxes ?? []), ...c.boxes]
  let out: Bytes, mime = report.mime
  if (report.format === 'image') ({ bytes: out, type: mime } = await cleanPicture(bytes, boxes, mime))
  else if (report.format === 'bmff' && boxes.length) ({ bytes: out, type: mime } = await cleanPicture(bytes, boxes, mime))
  else if (report.format === 'bmff') out = await (await import('./bmff.ts')).cleanBmff(bytes)
  else if (report.format === 'pdf') out = await (await import('./pdf.ts')).cleanPdf(bytes, boxes, report.findings.filter((f) => f.kind === 'covered-text').flatMap((f) => f.boxes ?? []), c.searchable, onProgress)
  else if (report.format === 'office') out = await office<Bytes>({ bytes, words: [...c.words], keep: new Set(c.keep) })
  else out = await cleanText(bytes, c.keep, c.words)

  const again = await scan(out, mime, c.words, onProgress, c.searchable)
  // Reading pixels twice can spell a kept value differently, so also match by position.
  const mine = (kind: string) => kept.filter((f) => f.kind === kind).flatMap((f) => f.boxes ?? [])
  const left = again.findings.filter((f) => f.fix !== 'manual' && !(f.fix === 'choice' && (c.keep.has(f.id) || (f.boxes?.length && f.boxes.every((b) => mine(f.kind).some((m) => overlaps(m, b)))))))
  return { bytes: out, mime, left, pages: again.pages }
}
