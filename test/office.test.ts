import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cleanOffice, scanOffice } from '../src/engine/office.ts'
import { readZip, writeZip } from '../src/engine/zip.ts'
import type { Bytes, Finding } from '../src/engine/types.ts'

const enc = (s: string) => new TextEncoder().encode(s)
const text = (b: Uint8Array) => new TextDecoder(b[0] === 0xff ? 'utf-16le' : 'utf-8').decode(b)
const O = 'http://schemas.openxmlformats.org/'
const R = O + 'officeDocument/2006/relationships'
const NS = `xmlns:w="${O}wordprocessingml/2006/main" xmlns:a="${O}drawingml/2006/main" xmlns:x="${O}spreadsheetml/2006/main" xmlns:p="${O}presentationml/2006/main" xmlns:r="${R}"`
const PNG = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII='), (c) => c.charCodeAt(0))

/** A JPEG carrying a comment, as cameras and editors write them. */
function jpeg(comment: string): Uint8Array {
  const c = enc(comment)
  return Uint8Array.from([0xff, 0xd8, 0xff, 0xfe, 0, c.length + 2, ...c, 0xff, 0xda, 0, 8, 1, 1, 0, 0, 0x3f, 0, 0x12, 0xff, 0xd9])
}

const xml = (root: string, body: string, extra = '') => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<${root} ${NS} ${extra}>${body}</${root.split(' ')[0]}>`
type Rel = [id: string, type: string, target: string, external?: boolean]
const rels = (...list: Rel[]) => `<?xml version="1.0"?><Relationships xmlns="${O}package/2006/relationships">${list.map(([id, type, target, ext]) =>
  `<Relationship Id="${id}" Type="${R}/${type}" Target="${target}"${ext ? ' TargetMode="External"' : ''}/>`).join('')}</Relationships>`

async function pack(parts: Record<string, string | Uint8Array>): Promise<Bytes> {
  const overrides = Object.keys(parts).filter((n) => n.endsWith('.xml')).map((n) => `<Override PartName="/${n}" ContentType="application/xml"/>`).join('')
  const types = `<?xml version="1.0"?><Types xmlns="${O}package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="vml" ContentType="application/vnd.openxmlformats-officedocument.vmlDrawing"/><Default Extension="jpg" ContentType="image/jpeg"/><Default Extension="png" ContentType="image/png"/><Default Extension="emf" ContentType="image/x-emf"/><Default Extension="bin" ContentType="application/vnd.ms-office.vbaProject"/>${overrides}</Types>`
  return writeZip(new Map(Object.entries({ '[Content_Types].xml': types, ...parts }).map(([n, v]) => [n, typeof v === 'string' ? enc(v) : v])))
}

const has = (cmd: string) => !spawnSync(cmd, ['--version']).error

/** What Word and Excel are strict about. */
async function checkPackage(bytes: Bytes) {
  const files = await readZip(bytes)
  const types = text(files.get('[Content_Types].xml')!)
  const defaults = [...types.matchAll(/Default Extension="([^"]+)"/g)].map((m) => m[1].toLowerCase())
  const overrides = [...types.matchAll(/Override PartName="\/([^"]+)"/g)].map((m) => m[1])
  for (const o of overrides) assert.ok(files.has(o), 'dangling override ' + o)
  for (const name of files.keys()) assert.ok(overrides.includes(name) || defaults.includes(name.split('.').pop()!.toLowerCase()), 'no content type for ' + name)
  const ids = new Map<string, Set<string>>()
  for (const [name, data] of files) {
    if (!name.endsWith('.rels')) continue
    const source = name.replace(/_rels\/([^/]*)\.rels$/, '$1')
    if (source) assert.ok(files.has(source), 'rels without a part: ' + name)
    const set = new Set<string>()
    ids.set(source, set)
    for (const [tag] of text(data).matchAll(/<Relationship [^>]*>/g)) {
      set.add(tag.match(/Id="([^"]*)"/)![1])
      if (tag.includes('TargetMode="External"')) continue
      const target = tag.match(/Target="([^"]*)"/)![1]
      const path = new URL(target, 'file:///' + source).pathname.slice(1)
      assert.ok(files.has(path), `missing target ${target} of ${name}`)
    }
  }
  const xmls = [...files].filter(([n]) => /\.(xml|rels|vml)$/.test(n))
  for (const [name, data] of xmls) for (const m of text(data).matchAll(/\sr:(?:id|embed|link)="([^"]*)"/g)) assert.ok(ids.get(name)?.has(m[1]), `${name}: unresolved ${m[1]}`)
  if (has('xmllint')) {
    const dir = mkdtempSync(join(tmpdir(), 'unsaid-'))
    try {
      const paths = xmls.map(([, data], i) => {
        const path = join(dir, i + '.xml')
        writeFileSync(path, data)
        return path
      })
      const r = spawnSync('xmllint', ['--noout', ...paths], { encoding: 'utf8' })
      assert.equal(r.status, 0, r.stderr)
    } finally {
      rmSync(dir, { recursive: true })
    }
  }
  return files
}

/** No marker may survive in any part, and only what is allowed may still be reported. */
async function cleanAndCheck(input: Bytes, keep: string[] = [], words: string[] = []) {
  const output = await cleanOffice(input, new Set(keep), words)
  const files = await checkPackage(output)
  const everything = [...files].map(([n, d]) => n + '\n' + new TextDecoder().decode(d)).join('\n')
  assert.deepEqual(everything.match(/ZZ\w+/g), null)
  const after = await scanOffice(output, words)
  assert.deepEqual(after.filter((f) => f.fix !== 'manual' && !keep.includes(f.id)), [])
  return { files, after, everything }
}

const evidence = (list: Finding[], kind: string) => list.filter((f) => f.kind === kind).map((f) => f.evidence).join(' | ')

const run = (t: string, props = '') => `<w:r><w:rPr>${props}</w:rPr><w:t xml:space="preserve">${t}</w:t></w:r>`
const who = 'w:author="ZZeditor" w:date="2020-01-01T00:00:00Z"'

function docxParts(): Record<string, string | Uint8Array> {
  const core = `<cp:coreProperties xmlns:cp="${O}package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/"><dc:creator>ZZauthor</dc:creator><dc:title>ZZtitle</dc:title><cp:lastModifiedBy>ZZlast</cp:lastModifiedBy><cp:revision>7</cp:revision></cp:coreProperties>`
  const body = `<w:body>
<w:p w:rsidR="00AB12CD"><w:pPr><w:pPrChange ${who}><w:pPr/></w:pPrChange></w:pPr>${run('Visible ')}<w:del ${who}><w:r><w:delText>ZZdeleted words</w:delText></w:r></w:del><w:ins ${who}>${run('inserted stays')}</w:ins></w:p>
<w:p>${run('Mail jan')}${run('e.doe@acme', '<w:b/>')}${run('.io now')}<w:r><w:commentReference w:id="0"/></w:r></w:p>
<w:p><w:commentRangeStart w:id="0"/>${run('ZZhidden', '<w:vanish/>')}${run('shown', '<w:vanish w:val="0"/>')}<w:commentRangeEnd w:id="0"/></w:p>
<w:p><w:pPr><w:rPr><w:del ${who}/></w:rPr></w:pPr>${run('first half ')}</w:p>
<w:p>${run('second half')}</w:p>
<w:tbl><w:tr><w:trPr><w:del ${who}/></w:trPr><w:tc><w:p><w:del ${who}><w:r><w:delText>ZZrow</w:delText></w:r></w:del></w:p></w:tc></w:tr><w:tr><w:tc><w:p>${run('kept cell')}</w:p></w:tc><w:tc><w:tcPr><w:cellDel ${who}/></w:tcPr><w:p>${run('ZZcell')}</w:p></w:tc></w:tr></w:tbl>
<w:p><w:moveFrom ${who}>${run('ZZmoved')}</w:moveFrom><w:r><w:drawing><a:blip r:embed="img"/><a:blip r:embed="emf"/></w:drawing></w:r><w:del ${who}><w:r><w:drawing><a:blip r:embed="gone"/></w:drawing></w:r></w:del></w:p>
<w:p><w:r><w:drawing><a:blip r:link="track"/></w:drawing></w:r><w:hyperlink r:id="local">${run('a file')}</w:hyperlink><w:hyperlink r:id="mail">${run('write me')}</w:hyperlink><w:hyperlink r:id="web">${run('a site')}</w:hyperlink></w:p>
<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> HYPERLINK "mailto:bo</w:instrText></w:r><w:r><w:instrText>b@secretmail.net" </w:instrText></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>
<w:sectPr><w:headerReference w:type="default" r:id="h"/></w:sectPr></w:body>`
  return {
    '_rels/.rels': rels(['a', 'officeDocument', 'word/document.xml'], ['b', 'metadata/core-properties', 'docProps/core.xml'], ['c', 'extended-properties', 'docProps/app.xml'], ['d', 'metadata/thumbnail', 'docProps/thumbnail.jpg']),
    'docProps/core.xml': core,
    'docProps/app.xml': `<Properties xmlns="${O}officeDocument/2006/extended-properties"><Company>ZZcompany</Company><Template>ZZtemplate.dotm</Template><TotalTime>93</TotalTime></Properties>`,
    'docProps/thumbnail.jpg': jpeg('ZZthumb'),
    'word/document.xml': xml('w:document', body),
    'word/_rels/document.xml.rels': rels(['s', 'settings', 'settings.xml'], ['cm', 'comments', 'comments.xml'], ['pp', 'people', 'people.xml'], ['h', 'header', 'header1.xml'],
      ['cx', 'customXml', '../customXml/item1.xml'], ['img', 'image', 'media/image1.jpg'], ['gone', 'image', 'media/deleted.jpg'], ['old', 'image', 'media/orphan.jpg'],
      ['track', 'image', 'http://t.example.net/ZZpixel.gif', true], ['local', 'hyperlink', 'file:///C:/Users/ZZname/secret.docx', true],
      ['mail', 'hyperlink', 'mailto:jane.doe@acme.io', true], ['web', 'hyperlink', 'https://acme.io/page?a=1&amp;b=2', true], ['emf', 'image', 'media/pic.emf']),
    'word/settings.xml': xml('w:settings', `<w:attachedTemplate r:id="t"/><w:rsids><w:rsidRoot w:val="00112233"/></w:rsids><w:docVars><w:docVar w:name="k" w:val="ZZvar"/></w:docVars>`),
    'word/_rels/settings.xml.rels': rels(['t', 'attachedTemplate', 'file:///C:\\Users\\ZZname\\Normal.dotm', true]),
    'word/comments.xml': xml('w:comments', `<w:comment w:id="0" w:author="ZZcommenter"><w:p>${run('ZZcomment body')}</w:p></w:comment>`),
    'word/people.xml': '<people><person author="ZZperson"/></people>',
    'word/header1.xml': '\ufeff' + xml('w:hdr', `<w:p>${run('Call +91 98765 43210')}</w:p>`),
    'customXml/item1.xml': '<root><client>ZZcustom</client></root>',
    'customXml/_rels/item1.xml.rels': rels(['p', 'customXmlProps', 'itemProps1.xml']),
    'customXml/itemProps1.xml': '<ds>ZZprops</ds>',
    'word/media/image1.jpg': jpeg('ZZcamera'),
    'word/media/deleted.jpg': jpeg('ZZdeletedimage'),
    'word/media/orphan.jpg': jpeg('ZZorphanimage'),
    'word/media/pic.emf': Uint8Array.from([1, 0, 0, 0]),
    'word/leftover.xml': '<x>ZZleftover</x>',
  }
}

test('docx: hidden baggage is reported, removed, and the package stays valid', async () => {
  const input = await pack(docxParts())
  const found = await scanOffice(input)
  assert.equal(new Set(found.map((f) => f.id)).size, found.length)
  assert.deepEqual(found.map((f) => f.id), (await scanOffice(input)).map((f) => f.id))
  assert.match(evidence(found, 'deleted-text'), /ZZdeleted words.*ZZeditor/)
  assert.match(evidence(found, 'deleted-text'), /ZZrow/)
  assert.match(evidence(found, 'author'), /ZZauthor/)
  assert.match(evidence(found, 'hidden-text'), /ZZhidden/)
  assert.match(evidence(found, 'comment'), /ZZcommenter.*ZZcomment body/)
  assert.match(evidence(found, 'remote-content'), /ZZpixel/)
  assert.match(evidence(found, 'local-path'), /ZZname/)
  assert.equal(found.filter((f) => f.kind === 'email').map((f) => f.evidence).sort().join(), 'bob@secretmail.net,jane.doe@acme.io')
  assert.match(found.find((f) => f.evidence === 'jane.doe@acme.io')!.where!, /Document and 1 more/)

  const { files, after, everything } = await cleanAndCheck(input)
  assert.deepEqual(after.map((f) => f.kind), ['unchecked-file'])
  const doc = text(files.get('word/document.xml')!)
  assert.doesNotMatch(everything, /jane|secretmail|98765|w:del\b|w:ins\b|rsid|Change/)
  assert.match(doc, /inserted stays/)
  assert.match(doc, />shown</)
  assert.match(doc, /first half <\/w:t><\/w:r><w:r><w:rPr><\/w:rPr><w:t xml:space="preserve">second half/)
  assert.match(doc, /Mail █{12}<\/w:t>/)
  assert.match(doc, /a file/)
  assert.match(everything, /https:\/\/acme\.io\/page\?a=1&amp;b=2/)
  assert.ok(!files.has('docProps/core.xml') && !files.has('word/media/deleted.jpg') && files.has('word/media/image1.jpg'))

  if (process.platform === 'darwin' && !spawnSync('textutil', ['-help']).error) {
    const path = join(tmpdir(), `unsaid-${process.pid}.docx`)
    writeFileSync(path, await cleanOffice(input, new Set()))
    const r = spawnSync('textutil', ['-convert', 'txt', '-stdout', path], { encoding: 'utf8' })
    rmSync(path)
    assert.match(r.stdout, /Visible inserted stays[\s\S]*first half second half[\s\S]*kept cell/)
  }
})

test('kept ids survive cleaning; custom replacement and own words work', async () => {
  const input = await pack(docxParts())
  const keep = (await scanOffice(input)).find((f) => f.evidence === 'jane.doe@acme.io')!.id
  const { after, everything } = await cleanAndCheck(input, [keep])
  assert.ok(after.some((f) => f.id === keep))
  assert.match(everything, /mailto:jane\.doe@acme\.io/)
  const out = await readZip(await cleanOffice(input, new Set(), ['kept cell'], (kind) => `[${kind}]`))
  assert.match(text(out.get('word/document.xml')!), /\[word\]/)
  assert.match(text(out.get('word/header1.xml')!), /Call \[phone\]/)
})

function xlsxParts(): Record<string, string | Uint8Array> {
  const sheet = (body: string, extra = '') => xml('x:worksheet', `${extra}<x:sheetData>${body}</x:sheetData>`)
  return {
    '_rels/.rels': rels(['a', 'officeDocument', 'xl/workbook.xml']),
    'xl/workbook.xml': xml('x:workbook', `<mc:AlternateContent xmlns:mc="${O}markup-compatibility/2006"><mc:Choice Requires="x15"><ac:absPath xmlns:ac="http://schemas.microsoft.com/office/spreadsheetml/2010/11/ac" url="C:\\Users\\ZZfolder\\"/></mc:Choice></mc:AlternateContent><x:sheets><x:sheet name="Main" sheetId="1" r:id="s1"/><x:sheet name="Costs" sheetId="2" state="veryHidden" r:id="s2"/></x:sheets>`),
    'xl/_rels/workbook.xml.rels': rels(['s1', 'worksheet', 'worksheets/sheet1.xml'], ['s2', 'worksheet', 'worksheets/sheet2.xml'], ['ss', 'sharedStrings', 'sharedStrings.xml'], ['pe', 'person', 'persons/person.xml'], ['rh', 'revisionHeaders', 'revisions/revisionHeaders.xml']),
    'xl/sharedStrings.xml': xml('x:sst', '<x:si><x:r><x:t>boss@</x:t></x:r><x:r><x:t>corp.io</x:t></x:r></x:si><x:si><x:t>layoffs in May</x:t></x:si><x:si><x:t>ZZorphan</x:t></x:si>'),
    'xl/worksheets/sheet1.xml': sheet('<x:row r="1"><x:c r="A1" t="s"><x:v>0</x:v></x:c><x:c r="B1" s="3"><x:v>4111111111111111</x:v></x:c><x:c r="C1" t="str"><x:f>"card "&amp;B1</x:f><x:v>card 4111111111111111</x:v></x:c></x:row><x:row r="2" hidden="1"><x:c r="A2" t="inlineStr"><x:is><x:t>salary table</x:t></x:is></x:c></x:row>') .replace('</x:worksheet>', '<x:legacyDrawing r:id="v"/></x:worksheet>'),
    'xl/worksheets/_rels/sheet1.xml.rels': rels(['c', 'comments', '../comments1.xml'], ['v', 'vmlDrawing', '../drawings/vml1.vml'], ['t', 'threadedComment', '../threadedComments/tc1.xml'], ['tb', 'table', '../tables/table1.xml'], ['dg', 'drawing', '../drawings/drawing1.xml']),
    'xl/tables/table1.xml': xml('x:table', '<x:tableColumns count="1"><x:tableColumn id="1" name="boss@corp.io"/></x:tableColumns>'),
    'xl/drawings/drawing1.xml': '<cx:data xmlns:cx="urn:chartex"><cx:pt idx="0">boss@corp.io</cx:pt><cx:off>123456789012</cx:off></cx:data>',
    'xl/worksheets/sheet2.xml': sheet('<x:row r="1"><x:c r="A1" t="s"><x:v>1</x:v></x:c></x:row>'),
    'xl/comments1.xml': xml('x:comments', '<x:authors><x:author>ZZxauthor</x:author></x:authors><x:commentList><x:comment ref="A1"><x:text><x:t>ZZnote</x:t></x:text></x:comment></x:commentList>'),
    'xl/threadedComments/tc1.xml': '<ThreadedComments><threadedComment><text>ZZthread</text></threadedComment></ThreadedComments>',
    'xl/persons/person.xml': '<personList><person displayName="ZZdisplay"/></personList>',
    'xl/revisions/revisionHeaders.xml': '<headers userName="ZZrevuser"/>',
    'xl/drawings/vml1.vml': '<xml xmlns:v="urn:schemas-microsoft-com:vml" xmlns:x="urn:schemas-microsoft-com:office:excel"><v:shape id="s"><v:textbox><div>ZZvml<br></div></v:textbox><x:ClientData ObjectType="Note"/></v:shape></xml>',
  }
}

test('xlsx: hidden sheets and rows are reported, numbers are covered, comments go', async () => {
  const parts = xlsxParts()
  // UTF-16 parts must be read like any other.
  const sst = parts['xl/sharedStrings.xml'] as string
  parts['xl/sharedStrings.xml'] = new Uint8Array(Buffer.from('\ufeff' + sst.replace('UTF-8', 'UTF-16'), 'utf16le'))
  const input = await pack(parts)
  const found = await scanOffice(input)
  assert.match(evidence(found, 'hidden-sheet'), /Costs: layoffs in May/)
  assert.match(evidence(found, 'hidden-rows'), /salary table/)
  assert.match(evidence(found, 'card'), /4111111111111111/)
  assert.match(evidence(found, 'email'), /boss@corp\.io/)
  assert.match(evidence(found, 'deleted-text'), /ZZorphan/)
  assert.match(evidence(found, 'local-path'), /ZZfolder/)
  const { files, after, everything } = await cleanAndCheck(input)
  assert.deepEqual(after.map((f) => f.kind).sort(), ['hidden-rows', 'hidden-sheet'])
  assert.doesNotMatch(everything, /4111111111111111|boss@|corp\.io|legacyDrawing|AlternateContent/)
  assert.match(text(files.get('xl/worksheets/sheet1.xml')!), /<x:c r="B1" s="3" t="inlineStr"><x:is><x:t>█{12}<\/x:t>/)
})

test('pptx: speaker notes, comments and hidden slides', async () => {
  const slide = (t: string, attrs = '') => xml('p:sld', `<p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>${t}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld>`, attrs)
  const input = await pack({
    '_rels/.rels': rels(['a', 'officeDocument', 'ppt/presentation.xml']),
    'ppt/presentation.xml': xml('p:presentation', '<p:sldIdLst><p:sldId id="256" r:id="s1"/><p:sldId id="257" r:id="s2"/></p:sldIdLst>'),
    'ppt/_rels/presentation.xml.rels': rels(['s1', 'slide', 'slides/slide1.xml'], ['s2', 'slide', 'slides/slide2.xml'], ['ca', 'commentAuthors', 'commentAuthors.xml']),
    'ppt/slides/slide1.xml': slide('Plan for ann@corp.io'),
    'ppt/slides/slide2.xml': slide('Backup numbers', 'show="0"'),
    'ppt/slides/_rels/slide1.xml.rels': rels(['n', 'notesSlide', '../notesSlides/notesSlide1.xml'], ['c', 'comments', '../comments/comment1.xml']),
    'ppt/notesSlides/notesSlide1.xml': xml('p:notes', '<a:p><a:r><a:t>ZZdo not say this</a:t></a:r></a:p>'),
    'ppt/notesSlides/_rels/notesSlide1.xml.rels': rels(['s', 'slide', '../slides/slide1.xml']),
    'ppt/comments/comment1.xml': xml('p:cmLst', '<p:cm authorId="0"><p:text>ZZreview</p:text></p:cm>'),
    'ppt/commentAuthors.xml': xml('p:cmAuthorLst', '<p:cmAuthor id="0" name="ZZreviewer"/>'),
  })
  const found = await scanOffice(input)
  assert.match(evidence(found, 'speaker-notes'), /ZZdo not say this/)
  assert.match(evidence(found, 'comment'), /ZZreviewer/)
  assert.equal(found.find((f) => f.kind === 'hidden-slide')!.where!.startsWith('Slide 2'), true)
  const { after } = await cleanAndCheck(input)
  assert.deepEqual(after.map((f) => f.kind), ['hidden-slide'])
})

test('macros and embedded files are manual, never silently clean', async () => {
  const p = docxParts()
  p['word/_rels/document.xml.rels'] = (p['word/_rels/document.xml.rels'] as string).replace('</Relationships>', `<Relationship Id="vb" Type="${R}/vbaProject" Target="vbaProject.bin"/><Relationship Id="ole" Type="${R}/oleObject" Target="embeddings/o.bin"/></Relationships>`)
  p['word/document.xml'] = (p['word/document.xml'] as string).replace('<w:sectPr>', '<w:p><w:r><w:object r:id="ole"/></w:r></w:p><w:sectPr>')
  p['word/vbaProject.bin'] = enc('macro')
  p['word/embeddings/o.bin'] = enc('ole')
  const kinds = (await cleanAndCheck(await pack(p))).after.map((f) => f.kind).sort()
  assert.deepEqual(kinds, ['embedded-file', 'macros', 'unchecked-file'])
})

test('hostile input gets a readable error', async () => {
  const bad = async (doc: string, message: RegExp) => assert.rejects(scanOffice(await pack({ '_rels/.rels': rels(['a', 'officeDocument', 'word/document.xml']), 'word/document.xml': doc })), message)
  await bad('<!DOCTYPE x [<!ENTITY a "aaaa">]><x>&a;</x>', /entity/)
  await bad('<w:document><w:body>', /damaged/)
  await bad('<a></b>', /damaged/)
  await bad('<' + 'a'.repeat(2_000_000), /damaged/)
  await bad('<a>'.repeat(100_000) + '</a>'.repeat(100_000), /nested/)
  await assert.rejects(scanOffice(await writeZip(new Map([['a.txt', enc('x')]]))), /not a Word/)
  await assert.rejects(scanOffice(Uint8Array.from([0xd0, 0xcf, 0x11, 0xe0])), /password/)
})

test('mutated files either work or fail with a plain Error', async () => {
  const files = await readZip(await pack(docxParts()))
  let seed = 1
  const rand = (n: number) => (seed = (seed * 48271) % 2147483647) % n
  const bits = ['<', '>', '"', '/', '</w:p>', '<w:del>', '<!--', '&#99999999;', 'r:id="x"', '']
  for (let i = 0; i < 150; i++) {
    const copy = new Map(files)
    const names = [...copy.keys()]
    const name = names[rand(names.length)]
    const s = new TextDecoder('latin1').decode(copy.get(name)!)
    const at = rand(s.length + 1)
    copy.set(name, Uint8Array.from(s.slice(0, at) + bits[rand(bits.length)] + s.slice(at + rand(20)), (c) => c.charCodeAt(0)))
    try {
      await cleanOffice(await writeZip(copy), new Set())
    } catch (e) {
      assert.equal((e as Error).constructor, Error, String((e as Error).cause ?? e))
      assert.doesNotMatch((e as Error).message, /could not be read/, String((e as Error).cause))
    }
  }
})

test('a 20 MB shared string table is handled quickly', async () => {
  const si = Array.from({ length: 200_000 }, (_, i) => `<x:si><x:t>row ${i} ordinary words to fill the cell ${i % 1000 ? '' : `user${i}@corp.io`}</x:t></x:si>`).join('')
  const cells = Array.from({ length: 200_000 }, (_, i) => `<x:c r="A${i + 1}" t="s"><x:v>${i}</x:v></x:c>`).join('')
  const p = xlsxParts()
  p['xl/sharedStrings.xml'] = xml('x:sst', si + ' '.repeat(5_000_000))
  p['xl/worksheets/sheet1.xml'] = xml('x:worksheet', `<x:sheetData><x:row r="1">${cells}</x:row></x:sheetData>`)
  const input = await pack(p)
  const start = performance.now()
  const found = await scanOffice(input)
  const ms = performance.now() - start
  console.log(`scan of large workbook: ${ms.toFixed(0)} ms`)
  assert.equal(found.filter((f) => f.kind === 'email').length, 201) // 200 rows and the table column
  assert.ok(ms < 15000) // only here to catch quadratic behaviour
})

const docx = (body: string, extra: Record<string, string> = {}, more: Rel[] = []) => pack({
  '_rels/.rels': rels(['a', 'officeDocument', 'word/document.xml']),
  'word/document.xml': xml('w:document', `<w:body>${body}</w:body>`),
  'word/_rels/document.xml.rels': rels(...more),
  ...extra,
})
const para = (t: string, props = '') => `<w:p>${run(t, props)}</w:p>`

test('values and own words are found in any attribute, comment or name', async () => {
  const input = await docx(`<w:sdt><w:sdtPr><w:tag w:val="ZZword tag@corp.io"/></w:sdtPr><w:sdtContent>${para('x')}</w:sdtContent></w:sdt>
<w:p><w:permStart w:id="1" w:ed="CORP\\ZZword"/><w:bookmarkStart w:id="2" w:name="ZZword_mark"/></w:p><!-- ZZword -->`)
  const found = await scanOffice(input, ['ZZword'])
  assert.match(found.filter((f) => f.fix === 'manual').map((f) => f.where).join(), /bookmark name/)
  const output = await cleanOffice(input, new Set(), ['ZZword'])
  const doc = text((await checkPackage(output)).get('word/document.xml')!)
  assert.deepEqual(doc.match(/ZZword\w*|tag@corp/g), ['ZZword_mark'])
  const after = await scanOffice(output, ['ZZword'])
  assert.deepEqual(after.map((f) => f.fix), ['manual'])

  const p = xlsxParts()
  p['xl/workbook.xml'] = (p['xl/workbook.xml'] as string).replace('name="Main"', 'name="ann@corp.io"')
  const book = await cleanOffice(await pack(p), new Set())
  assert.ok((await scanOffice(book)).some((f) => f.fix === 'manual' && f.evidence === 'ann@corp.io' && /sheet name/.test(f.where!)))
})

test('invisible formatting is reported, but white on a dark background is not', async () => {
  const styles = xml('w:styles', '<w:style w:type="paragraph" w:default="1" w:styleId="N"><w:rPr><w:vanish/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="S"><w:rPr><w:vanish w:val="0"/></w:rPr></w:style>')
  const s = '<w:pPr><w:pStyle w:val="S"/></w:pPr>'
  const input = await docx(`${para('by default style')}<w:p>${s}${run('ghost', '<w:color w:val="FEFEFE"/>')}${run('speck', '<w:sz w:val="2"/>')}</w:p>
<w:tbl><w:tr><w:tc><w:tcPr><w:shd w:fill="000080"/></w:tcPr><w:p>${s}${run('on navy', '<w:color w:val="FFFFFF"/>')}</w:p></w:tc></w:tr></w:tbl>`, { 'word/styles.xml': styles }, [['s', 'styles', 'styles.xml']])
  const found = await scanOffice(input)
  assert.equal(found.map((f) => f.evidence).sort().join(), 'by default style,ghost,speck')

  const p = xlsxParts()
  p['xl/workbook.xml'] = (p['xl/workbook.xml'] as string).replace('</x:sheets>', '</x:sheets><x:definedNames><x:definedName name="n" hidden="1">"stash"</x:definedName></x:definedNames>')
  p['xl/_rels/workbook.xml.rels'] = (p['xl/_rels/workbook.xml.rels'] as string).replace('</Relationships>', `<Relationship Id="st" Type="${R}/styles" Target="styles.xml"/></Relationships>`)
  p['xl/styles.xml'] = xml('x:styleSheet', '<x:fonts><x:font/><x:font><x:color rgb="FFFFFFFF"/></x:font></x:fonts><x:cellXfs><x:xf/><x:xf fontId="1"/></x:cellXfs>')
  p['xl/worksheets/sheet1.xml'] = xml('x:worksheet', '<x:sheetData><x:row r="1"><x:c r="A1" s="1" t="str"><x:v>ghost cell</x:v></x:c></x:row><x:row r="2" ht="0"><x:c r="A2" t="str"><x:v>flat row</x:v></x:c></x:row></x:sheetData>')
  const sheet = await scanOffice(await pack(p))
  for (const [kind, evidenceOf] of [['hidden-text', /ghost cell/], ['hidden-rows', /flat row/], ['hidden-name', /stash/]] as const) assert.match(evidence(sheet, kind), evidenceOf)

  const shape = (t: string, x: number, rpr = '') => `<p:sp><p:spPr><a:xfrm><a:off x="${x}" y="0"/><a:ext cx="10" cy="10"/></a:xfrm></p:spPr><p:txBody><a:p><a:r>${rpr}<a:t>${t}</a:t></a:r></a:p></p:txBody></p:sp>`
  const deck = await pack({
    '_rels/.rels': rels(['a', 'officeDocument', 'p.xml']),
    'p.xml': xml('p:presentation', '<p:sldIdLst><p:sldId id="256" r:id="s"/></p:sldIdLst><p:sldSz cx="100" cy="100"/>'),
    '_rels/p.xml.rels': rels(['s', 'slide', 's.xml'], ['x', 'slide', 'unlisted.xml'], ['l', 'slideLayout', 'l.xml']),
    's.xml': xml('p:sld', `<p:cSld><p:spTree>${shape('parked', 500)}${shape('pale', 0, '<a:rPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill></a:rPr>')}</p:spTree></p:cSld>`),
    'unlisted.xml': xml('p:sld', `<p:cSld><p:spTree>${shape('ZZunlisted', 0)}</p:spTree></p:cSld>`),
    'l.xml': xml('p:sldLayout', `<p:cSld><p:spTree>${shape('old client name', 0)}</p:spTree></p:cSld>`),
  })
  const seen = await scanOffice(deck)
  assert.deepEqual(seen.map((f) => f.evidence).sort(), ['ZZunlisted', 'old client name', 'pale', 'parked'])
  await cleanAndCheck(deck)
})

test('text parts and oddly typed markup are searched', async () => {
  const input = await docx(`<w:altChunk r:id="c"/>`, { 'word/chunk.html': '<!DOCTYPE html><p>mail ZZ@corp.io</p>', 'word/art.svg': '<!DOCTYPE svg><svg><text>art@corp.io</text></svg>' }, [['c', 'aFChunk', 'chunk.html'], ['i', 'customThing', 'art.svg']])
  const out = await readZip(await cleanOffice(input, new Set()))
  assert.doesNotMatch(text(out.get('word/chunk.html')!) + text(out.get('word/art.svg')!), /corp\.io/)
})

test('table headings give bare values their meaning', async () => {
  const cell = (t: string) => `<w:tc>${para(t)}</w:tc>`
  const word = await docx(`<w:tbl><w:tr>${cell('Account number')}${cell('SSN')}</w:tr><w:tr>${cell('50100234567891')}${cell('123456789')}</w:tr></w:tbl>`)
  const p = xlsxParts()
  const str = (ref: string, t: string) => `<x:c r="${ref}" t="inlineStr"><x:is><x:t>${t}</x:t></x:is></x:c>`
  p['xl/worksheets/sheet1.xml'] = xml('x:worksheet', `<x:sheetData><x:row r="1">${str('A1', 'Phone')}${str('B1', 'Account number')}${str('C1', 'SSN')}</x:row><x:row r="2"><x:c r="A2"><x:v>9812345670</x:v></x:c><x:c r="B2"><x:v>50100234567891</x:v></x:c><x:c r="C2"><x:v>123456789</x:v></x:c></x:row></x:sheetData>`)
  for (const [input, values] of [[word, ['123456789', '50100234567891']], [await pack(p), ['123456789', '50100234567891', '9812345670']]] as const) {
    const found = await scanOffice(input)
    for (const v of values) assert.ok(found.some((f) => f.evidence === v), v)
    const out = await readZip(await cleanOffice(input, new Set()))
    for (const v of values) for (const [name, data] of out) assert.doesNotMatch(text(data), new RegExp(`(?<![0-9])${v}(?![0-9])`), name)
  }
})
