import type { Box, Bytes, Finding } from './types.ts'
import { cleanImage, scanImage } from './image.ts'
import { burn, findOnPages, newCanvas, toBlob, wordRuns } from './page.ts'
import { ocr } from './ocr.ts'

// iOS silently gives a blank canvas above this many pixels.
const MAX_PIXELS = 16_000_000

export interface Preview { url: string; width: number; height: number }

export const decode = (bytes: Bytes, type = '') => createImageBitmap(new Blob([bytes], { type }))

/** Looks at the pixels: readable text and scannable codes. */
export async function scanPixels(img: ImageBitmap, words: readonly string[]): Promise<Finding[]> {
  const long = Math.max(img.width, img.height)
  const scale = Math.min(long < 1600 ? 2 : Math.min(1, 3200 / long), Math.sqrt(MAX_PIXELS / (img.width * img.height)))
  const ctx = newCanvas(img.width * scale, img.height * scale)
  ctx.fillStyle = '#fff' // transparent screenshots would read as black on black
  ctx.fillRect(0, 0, ctx.canvas.width, ctx.canvas.height)
  ctx.drawImage(img, 0, 0, ctx.canvas.width, ctx.canvas.height)
  const found = findOnPages([wordRuns(await ocr(ctx.canvas, 0))], words)
  return [...found, ...(await scanCodes(ctx.canvas, 0))]
}

/** QR codes and boarding-pass barcodes, in browsers that can read them (Chrome and Android today). */
export async function scanCodes(canvas: HTMLCanvasElement, page: number): Promise<Finding[]> {
  const Detector = (globalThis as any).BarcodeDetector
  if (!Detector) return []
  try {
    const codes: { rawValue: string; boundingBox: DOMRectReadOnly }[] = await new Detector().detect(canvas)
    return codes.map((c) => ({
      id: `code:${page}:${c.rawValue}`, kind: 'code', severity: 'medium', title: 'A code anyone can scan', fix: 'choice',
      evidence: c.rawValue.slice(0, 300) || 'A code we could not read',
      boxes: [{ page, x: c.boundingBox.x / canvas.width, y: c.boundingBox.y / canvas.height, w: c.boundingBox.width / canvas.width, h: c.boundingBox.height / canvas.height }],
    }))
  } catch {
    return [] // the platform has the class but no decoder behind it
  }
}

export async function scanPicture(bytes: Bytes, words: readonly string[]): Promise<{ findings: Finding[]; pages: Preview[] }> {
  const hidden = await scanImage(bytes)
  const img = await decode(bytes).catch(() => { throw new Error('This picture is damaged and can’t be shown.') })
  try {
    return { findings: [...hidden, ...(await scanPixels(img, words))], pages: [{ url: URL.createObjectURL(new Blob([bytes])), width: img.width, height: img.height }] }
  } finally {
    img.close()
  }
}

/** Without boxes the pixels stay exactly as they were. With boxes the picture is drawn again and saved fresh. */
export async function cleanPicture(bytes: Bytes, boxes: readonly Box[], type: string): Promise<{ bytes: Bytes; type: string }> {
  if (!boxes.length) return { bytes: await cleanImage(bytes), type }
  const img = await decode(bytes)
  const scale = Math.min(1, Math.sqrt(MAX_PIXELS / (img.width * img.height)))
  const ctx = newCanvas(img.width * scale, img.height * scale)
  ctx.drawImage(img, 0, 0, ctx.canvas.width, ctx.canvas.height)
  img.close()
  burn(ctx, boxes, 0)
  const blob = await toBlob(ctx.canvas, type === 'image/jpeg' ? 'image/jpeg' : 'image/png', 0.93)
  return { bytes: await cleanImage(new Uint8Array(await blob.arrayBuffer())), type: blob.type }
}
