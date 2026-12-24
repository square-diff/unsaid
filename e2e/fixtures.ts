import { writeZip } from '../src/engine/zip.ts'


const bin = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0) & 255)

/** A small PDF from objects; `more` is appended as a second save, the way PDF editors do it. */
export function pdf(objects: string[], trailer: string, more?: string[]): Uint8Array {
  let out = '%PDF-1.7\n', prev = 0
  const add = (list: string[], extra: string) => {
    const offs = list.map((o) => { const at = out.length; out += o + '\n'; return [+o.split(' ')[0], at] })
    const xref = out.length
    out += 'xref\n0 1\n0000000000 65535 f \n' + offs.map(([n, at]) => `${n} 1\n${String(at).padStart(10, '0')} 00000 n \n`).join('')
    out += `trailer\n<< /Size 20 /Root 1 0 R ${trailer} ${extra} >>\nstartxref\n${xref}\n%%EOF\n`
    prev = xref
  }
  add(objects, '')
  if (more) add(more, `/Prev ${prev}`)
  return bin(out)
}
const stream = (n: number, s: string) => `${n} 0 obj\n<< /Length ${s.length} >>\nstream\n${s}\nendstream\nendobj`

const page = (price: string) => stream(4, [
  'BT /F1 24 Tf 60 720 Td (Agreement for the north site) Tj ET',
  'BT /F1 14 Tf 60 660 Td (Signed by the buyer, Marlow Finch, on Monday.) Tj ET',
  '0 0 0 rg 165 654 130 20 re f', // a bar drawn over the name, text still underneath
  'BT /F1 14 Tf 60 620 Td (Write to finch@marlow-estates.com with questions.) Tj ET',
  '1 1 1 rg BT /F1 14 Tf 60 580 Td (WHITEONWHITE) Tj ET 0 0 0 rg',
  `BT /F1 14 Tf 60 540 Td (The price is ${price} pounds.) Tj ET`,
].join('\n'))

export const contract = pdf([
  '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj',
  '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj',
  '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Annots [7 0 R] /Resources << /Font << /F1 5 0 R >> >> >>\nendobj',
  page('OLDPRICE'),
  '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj',
  '6 0 obj\n<< /Author (Iris Vantongeren) /Producer (TestMaker) /CreationDate (D:20250102030405Z) >>\nendobj',
  '7 0 obj\n<< /Type /Annot /Subtype /Text /Rect [500 700 520 720] /T (Iris) /Contents (Dont tell them about the roof) >>\nendobj',
], '/Info 6 0 R', [page('NEWPRICE')])
export const contractSecrets = ['Marlow', 'Finch', 'finch', 'WHITEONWHITE', 'OLDPRICE', 'Iris', 'roof', 'TestMaker']

const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships', P = 'http://schemas.openxmlformats.org/package/2006', W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const xml = (s: string) => new TextEncoder().encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>${s}`)
export const letter = () => writeZip(new Map([
  ['[Content_Types].xml', xml(`<Types xmlns="${P}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>`)],
  ['_rels/.rels', xml(`<Relationships xmlns="${P}/relationships"><Relationship Id="rId1" Type="${R}/officeDocument" Target="word/document.xml"/><Relationship Id="rId2" Type="${P}/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>`)],
  ['docProps/core.xml', xml(`<cp:coreProperties xmlns:cp="${P}/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:creator>Iris Vantongeren</dc:creator></cp:coreProperties>`)],
  ['word/document.xml', xml(`<w:document xmlns:w="${W}"><w:body><w:p><w:r><w:t>We offer 90. </w:t></w:r><w:del w:id="1" w:author="Iris"><w:r><w:delText>We would take 60.</w:delText></w:r></w:del></w:p><w:p><w:r><w:t>Mail ma</w:t></w:r><w:r><w:t>x@north.io today</w:t></w:r></w:p></w:body></w:document>`)],
]))

const field = '/Tx BMC q BT /F1 12 Tf 0 g 2 6 Td (Mail priya@formfill.io) Tj ET Q EMC'
/** Text that PDF tools usually miss: a filled form field, letter-spaced text, and text too faint to notice. */
export const form = pdf([
  '1 0 obj\n<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [7 0 R] /DR << /Font << /F1 5 0 R >> >> >> >>\nendobj',
  '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj',
  '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Annots [7 0 R] /Resources << /Font << /F1 5 0 R >> >> >>\nendobj',
  stream(4, 'BT /F1 16 Tf 60 760 Td (Application) Tj ET BT 5 Tc /F1 14 Tf 60 700 Td (Card 4242424242424242) Tj 0 Tc 0 -40 Td (Please charge the card ) Tj 5 Tc (5555555555554444) Tj 0 Tc ET 0.97 g BT /F1 20 Tf 60 500 Td (FAINTWORDS) Tj ET'),
  '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj',
  '7 0 obj\n<< /Type /Annot /Subtype /Widget /FT /Tx /T (mail) /V (Mail priya@formfill.io) /DA (/F1 12 Tf 0 g) /F 4 /Rect [60 600 300 622] /P 3 0 R /AP << /N 8 0 R >> >>\nendobj',
  `8 0 obj\n<< /Type /XObject /Subtype /Form /BBox [0 0 240 22] /Resources << /Font << /F1 5 0 R >> >> /Length ${field.length} >>\nstream\n${field}\nendstream\nendobj`,
], '')
