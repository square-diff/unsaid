import type { Box, Finding } from './types.ts'
import { detect } from './detect.ts'
import { matchId, toFindings } from './text.ts'
import type { Word } from './ocr.ts'

/** A piece of text on a page that can say where any part of it sits. */
export interface Run { text: string; sep: string; box: (from: number, to: number) => Box }

// A recognised word has no reliable positions inside it, so covering part of it covers all of it.
export const wordRuns = (words: readonly Word[]): Run[] => words.map((w) => ({ text: w.text, sep: w.eol ? '\n' : ' ', box: () => w.box }))

export const overlaps = (a: Box, b: Box) => a.page === b.page && a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h

export function findOnPages(pages: readonly (readonly Run[])[], words: readonly string[]): Finding[] {
  const all = new Map<string, Finding>()
  for (const runs of pages) {
    const text = runs.map((r) => r.text + r.sep).join('')
    const starts: number[] = []
    let n = 0
    for (const r of runs) { starts.push(n); n += r.text.length + r.sep.length }
    const look = (s: string, real: (i: number) => number) => {
      const matches = detect(s, words)
      for (const f of toFindings(matches)) if (!all.has(f.id)) all.set(f.id, { ...f, where: undefined, boxes: [] })
      let i = 0
      for (const m of matches) {
        const from = real(m.start), to = real(m.end - 1) + 1
        while (i + 1 < runs.length && starts[i + 1] <= from) i++
        for (let j = i; j < runs.length && starts[j] < to; j++) {
          const x = Math.max(0, from - starts[j]), y = Math.min(runs[j].text.length, to - starts[j])
          if (y > x) all.get(matchId(m))!.boxes!.push(runs[j].box(x, y))
        }
      }
    }
    look(text, (i) => i)
    // L e t t e r - s p a c e d text arrives with a gap after every letter.
    const at: number[] = []
    let tight = '', last = 0
    for (const m of text.matchAll(/(?<=(?:^|\s)\S) (?=\S(?:\s|$))/g)) {
      for (let i = last; i < m.index; i++) at.push(i)
      tight += text.slice(last, m.index)
      last = m.index + 1
    }
    if (last) {
      for (let i = last; i < text.length; i++) at.push(i)
      look(tight + text.slice(last), (i) => at[i])
    }
  }
  if (pages.length > 1) for (const f of all.values()) {
    const on = [...new Set(f.boxes!.map((b) => b.page + 1))]
    f.where = on.length > 3 ? `Page ${on[0]} and ${on.length - 1} more` : `Page ${on.join(', ')}`
  }
  return [...all.values()]
}

/** Evens out what is too faint to notice but could be brought back by raising the contrast. */
export function wipe(ctx: CanvasRenderingContext2D, boxes: readonly Box[], page: number): void {
  const { width: W, height: H } = ctx.canvas
  for (const b of boxes) {
    if (b.page !== page) continue
    const x = Math.max(0, Math.floor(b.x * W) - 4), y = Math.max(0, Math.floor(b.y * H) - 4)
    const w = Math.min(W - x, Math.ceil(b.w * W) + 8), h = Math.min(H - y, Math.ceil(b.h * H) + 8)
    if (w <= 0 || h <= 0) continue
    const px = ctx.getImageData(x, y, w, h), d = px.data
    // The most common colour is the paper, not the letters.
    const seen = new Map<number, number>()
    for (let i = 0; i < d.length; i += 4) { const k = (d[i] << 16) | (d[i + 1] << 8) | d[i + 2]; seen.set(k, (seen.get(k) ?? 0) + 1) }
    const top = [...seen].reduce((a, b) => (b[1] > a[1] ? b : a))[0], c = [top >> 16, (top >> 8) & 255, top & 255]
    for (let i = 0; i < d.length; i += 4) if ([0, 1, 2].every((k) => Math.abs(d[i + k] - c[k]) <= FAINT)) { d[i] = c[0]; d[i + 1] = c[1]; d[i + 2] = c[2] }
    ctx.putImageData(px, x, y)
  }
}
/** Colour difference, of 255, below which text counts as invisible. */
export const FAINT = 20

/** Solid black, slightly larger than asked so that no edge of a letter shows. */
export function burn(ctx: CanvasRenderingContext2D, boxes: readonly Box[], page: number): void {
  const { width: W, height: H } = ctx.canvas
  ctx.save()
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  ctx.globalAlpha = 1
  ctx.globalCompositeOperation = 'source-over'
  ctx.filter = 'none'
  ctx.fillStyle = '#000'
  for (const b of boxes) {
    if (b.page !== page) continue
    const pad = Math.max(2, b.h * H * 0.12)
    ctx.fillRect(Math.floor(b.x * W - pad), Math.floor(b.y * H - pad), Math.ceil(b.w * W + pad * 2) + 1, Math.ceil(b.h * H + pad * 2) + 1)
  }
  ctx.restore()
}

export function newCanvas(width: number, height: number): CanvasRenderingContext2D {
  const c = document.createElement('canvas')
  c.width = Math.max(1, Math.round(width))
  c.height = Math.max(1, Math.round(height))
  const ctx = c.getContext('2d', { willReadFrequently: true })
  if (!ctx) throw new Error('Your browser ran out of memory for pictures. Close some tabs and try again.')
  return ctx
}

export const toBlob = (c: HTMLCanvasElement, type: string, quality?: number) =>
  new Promise<Blob>((ok, no) => c.toBlob((b) => (b ? ok(b) : no(new Error('Your browser couldn’t save this picture.'))), type, quality))
