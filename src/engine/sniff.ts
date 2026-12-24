export type Format = 'image' | 'bmff' | 'pdf' | 'office' | 'text'

const has = (b: Uint8Array, s: string, at = 0) => [...s].every((c, i) => b[at + i] === c.charCodeAt(0))

/** Decides by content, never by file name. Throws with advice when we can't handle the file. */
export function sniff(b: Uint8Array): Format {
  if (!b.length) throw new Error('This file is empty.')
  if ((b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) || has(b, '\x89PNG\r\n\x1a\n') || has(b, 'GIF8') || (has(b, 'RIFF') && has(b, 'WEBP', 8))) return 'image'
  if (['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip'].some((t) => has(b, t, 4))) return 'bmff'
  // Some PDFs have junk in front. A text that merely mentions the marker lacks the matching end.
  const latin = (part: Uint8Array) => new TextDecoder('latin1').decode(part)
  if (has(b, '%PDF-') || (latin(b.subarray(0, 1024)).includes('%PDF-') && latin(b.subarray(-2048)).includes('startxref'))) return 'pdf'
  if (has(b, 'PK\x03\x04')) {
    // The directory at the end lists file names uncompressed.
    if (new TextDecoder('latin1').decode(b.subarray(-65536 * 4)).includes('[Content_Types].xml')) return 'office'
    throw new Error('Zip archives can’t be checked as a whole. Unpack it and add the files inside.')
  }
  if (b[0] === 0xd0 && b[1] === 0xcf && b[2] === 0x11) throw new Error('This is the old Office format. Save it as .docx, .xlsx or .pptx and add that.')
  const head = b.subarray(0, 65536), utf16 = (b[0] === 0xff && b[1] === 0xfe) || (b[0] === 0xfe && b[1] === 0xff)
  if (!utf16 && head.includes(0)) throw new Error('This kind of file isn’t supported yet.')
  return 'text'
}
