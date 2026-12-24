import { createWorker, type Worker } from 'tesseract.js'
import type { Box } from './types.ts'

export interface Word { text: string; box: Box; eol: boolean }

const vendor = (p: string) => new URL(`vendor/${p}`, document.baseURI).href
let worker: Promise<Worker> | undefined

const getWorker = () => {
  worker ??= createWorker('eng', 1, {
    workerPath: vendor('tesseract/worker.min.js'), corePath: vendor('tesseract'), langPath: vendor('tesseract'),
    workerBlobURL: false, gzip: true, cacheMethod: 'none',
  })
  worker.catch(() => (worker = undefined))
  return worker
}

/** Reads the words in a picture on this device. shortcut: English and other Latin letters only, add language data when people ask for more. */
export async function ocr(canvas: HTMLCanvasElement, page: number): Promise<Word[]> {
  const { data } = await (await getWorker()).recognize(canvas, {}, { blocks: true, text: false })
  const W = canvas.width, H = canvas.height, out: Word[] = []
  for (const block of data.blocks ?? []) for (const par of block.paragraphs) for (const line of par.lines)
    line.words.forEach((w, i) => {
      if (w.confidence < 30 || !w.text.trim()) return
      const { x0, y0, x1, y1 } = w.bbox
      out.push({ text: w.text, eol: i === line.words.length - 1, box: { page, x: x0 / W, y: y0 / H, w: (x1 - x0) / W, h: (y1 - y0) / H } })
    })
  return out
}
