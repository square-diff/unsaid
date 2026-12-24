import { SvelteMap, SvelteSet } from 'svelte/reactivity'
import { clean, scan, type Box, type Cleaned, type Report } from '../engine/index.ts'
import type { Bytes } from '../engine/types.ts'
import { mask } from '../engine/text.ts'
import { writeZip } from '../engine/zip.ts'

export type Status = 'waiting' | 'scanning' | 'ready' | 'cleaning' | 'done' | 'error'

export class Item {
  id = crypto.randomUUID()
  file: File
  status = $state<Status>('waiting')
  report = $state.raw<Report>()
  result = $state.raw<Cleaned>()
  error = $state('')
  progress = $state<[number, number]>([0, 0])
  keep = new SvelteSet<string>()
  boxes = $state<Box[]>([])
  searchable = $state(true)
  outName = $state('')
  constructor(file: File) {
    this.file = file
  }
  get left() {
    return this.report?.findings.filter((f) => f.fix === 'manual') ?? []
  }
  get busy() {
    return this.status === 'waiting' || this.status === 'scanning' || this.status === 'cleaning'
  }
}

const saved = localStorage.getItem('unsaid-words')

export const app = $state({
  items: [] as Item[],
  current: '',
  desk: undefined as { text: string; name: string } | undefined,
  words: (saved ? JSON.parse(saved) : []) as string[],
  remember: saved !== null,
  uv: false,
})

export const current = () => app.items.find((i) => i.id === app.current)

const readBytes = async (f: File): Promise<Bytes> => new Uint8Array(await f.arrayBuffer())

const EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'text/plain': 'txt' }

/** File names leak too: "Asha Rao passport.pdf". */
function nameFor(file: File, mime: string): string {
  const dot = file.name.lastIndexOf('.'), base = dot > 0 ? file.name.slice(0, dot) : file.name
  let ext = dot > 0 ? file.name.slice(dot + 1) : 'bin'
  if (mime.startsWith('image/') && EXT[mime] && !(mime === 'image/jpeg' && /^jpe?g$/i.test(ext))) ext = EXT[mime]
  return `${mask(base, new Set(), app.words).text.replace(/[[\]]/g, '')}-clean.${ext}`
}

const drop = (pages?: { url: string }[]) => pages?.forEach((p) => URL.revokeObjectURL(p.url))

async function scanItem(item: Item) {
  item.status = 'scanning'
  drop(item.result?.pages)
  item.result = undefined
  const words = app.words
  try {
    const old = item.report
    item.report = await scan(await readBytes(item.file), item.file.type, app.words, (a, b) => (item.progress = [a, b]))
    drop(old?.pages)
    item.searchable = item.report.pages.length <= 30
    item.status = app.words === words ? 'ready' : 'waiting' // the list changed while we were reading
  } catch (e) {
    item.error = e instanceof Error && e.message ? e.message : 'Something went wrong while reading this file.'
    item.status = 'error'
  }
}

export async function cleanItem(item: Item) {
  if (!item.report || item.busy) return
  item.status = 'cleaning'
  item.progress = [0, 0]
  const words = app.words
  try {
    drop(item.result?.pages)
    item.result = await clean(await readBytes(item.file), item.report, { keep: new Set(item.keep), boxes: $state.snapshot(item.boxes), searchable: item.searchable, words: app.words }, (a, b) => (item.progress = [a, b]))
    if (app.words !== words) { item.status = 'waiting'; return void pump() }
    item.outName = nameFor(item.file, item.result.mime)
    item.status = 'done'
    if (item.id === app.current) app.uv = false
  } catch (e) {
    item.error = `No clean copy was made. ${e instanceof Error ? e.message : ''}`
    item.status = 'error'
  }
}

let running = false
async function pump() {
  if (running) return
  running = true
  for (let next; (next = app.items.find((i) => i.status === 'waiting')); ) await scanItem(next)
  running = false
}

export async function addFiles(files: Iterable<File>) {
  const list = [...files]
  if (!list.length) return
  // A single text file goes to the text desk, where it can be edited and swapped back.
  if (list.length === 1 && !app.items.length && list[0].size < 2_000_000) {
    try {
      const r = await scan(await readBytes(list[0]), list[0].type, app.words)
      if (r.format === 'text') return void (app.desk = { text: r.text!, name: list[0].name })
      drop(r.pages)
    } catch { /* shown on the item below */ }
  }
  const items = list.map((f) => new Item(f))
  app.desk = undefined
  app.items.push(...items)
  app.current = items[0].id
  app.uv = true
  await pump()
}

export function removeItem(item: Item) {
  drop(item.report?.pages)
  drop(item.result?.pages)
  const at = app.items.findIndex((i) => i.id === item.id)
  app.items.splice(at, 1)
  if (app.current === item.id) app.current = app.items[Math.min(at, app.items.length - 1)]?.id ?? ''
  if (!app.items.length) app.uv = false
}

export function setWords(words: string[], remember: boolean) {
  app.words = words
  app.remember = remember
  if (remember) localStorage.setItem('unsaid-words', JSON.stringify(words))
  else localStorage.removeItem('unsaid-words')
  for (const i of app.items) if (!i.busy) i.status = 'waiting'
  void pump()
}

export function save(bytes: BlobPart, name: string, type = 'application/octet-stream') {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(new Blob([bytes], { type }))
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000)
}

export async function saveAll() {
  const files = new SvelteMap<string, Uint8Array>()
  for (const i of app.items) {
    if (i.status !== 'done' || i.result!.left.length) continue
    let name = i.outName
    for (let n = 2; files.has(name); n++) name = i.outName.replace(/(\.[^.]*)?$/, `-${n}$1`)
    files.set(name, i.result!.bytes)
  }
  save(await writeZip(files), 'clean-files.zip')
}
