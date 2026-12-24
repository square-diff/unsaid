import type { Bytes } from './types.ts'

export interface PdfWord { text: string; x: number; y: number; w: number; h: number; /** Width of the text at font size 1. */ em: number }
export interface PdfPage { jpeg: Uint8Array; pxWidth: number; pxHeight: number; width: number; height: number; words: PdfWord[] }

const latin = (s: string) => s.replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-').replace(/…/g, '...').replace(/[^\x20-\x7e\xa0-\xff]/g, '?')

/** Writes a PDF that holds one picture per page and, on top, invisible words so it can be searched and read aloud. Nothing else. */
export function writePdf(pages: readonly PdfPage[]): Bytes {
  const parts: Uint8Array[] = [], offsets: number[] = []
  let size = 0
  const put = (d: string | Uint8Array) => {
    const b = typeof d === 'string' ? Uint8Array.from(d, (c) => c.charCodeAt(0)) : d
    parts.push(b)
    size += b.length
  }
  const obj = (n: number, body: string, stream?: Uint8Array) => {
    offsets[n] = size
    put(`${n} 0 obj\n${stream ? body.replace('>>', ` /Length ${stream.length} >>`) : body}\n`)
    if (stream) { put('stream\n'); put(stream); put('\nendstream\n') }
    put('endobj\n')
  }
  const f = (n: number) => +n.toFixed(3)
  put('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n')
  obj(1, '<< /Type /Catalog /Pages 2 0 R >>')
  obj(2, `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${4 + i * 3} 0 R`).join(' ')}] >>`)
  obj(3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>')
  pages.forEach((p, i) => {
    const n = 4 + i * 3
    let c = `q ${f(p.width)} 0 0 ${f(p.height)} 0 0 cm /I Do Q\n`
    if (p.words.length) {
      c += 'BT 3 Tr\n'
      for (const w of p.words) {
        if (!(w.h > 0 && w.w > 0 && w.em > 0)) continue
        c += `/F ${f(w.h)} Tf ${f((100 * w.w) / (w.em * w.h))} Tz 1 0 0 1 ${f(w.x)} ${f(p.height - w.y - w.h * 0.8)} Tm (${latin(w.text).replace(/[\\()]/g, '\\$&')} ) Tj\n`
      }
      c += 'ET\n'
    }
    obj(n, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${f(p.width)} ${f(p.height)}] /Contents ${n + 1} 0 R /Resources << /XObject << /I ${n + 2} 0 R >> /Font << /F 3 0 R >> >> >>`)
    obj(n + 1, '<< >>', Uint8Array.from(c, (ch) => ch.charCodeAt(0)))
    obj(n + 2, `<< /Type /XObject /Subtype /Image /Width ${p.pxWidth} /Height ${p.pxHeight} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode >>`, p.jpeg)
  })
  const xref = size
  put(`xref\n0 ${offsets.length}\n0000000000 65535 f \n${offsets.slice(1).map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`)
  const out = new Uint8Array(size)
  let at = 0
  for (const b of parts) { out.set(b, at); at += b.length }
  return out
}
