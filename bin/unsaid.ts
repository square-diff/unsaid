#!/usr/bin/env node
// The same checks without a browser: for git hooks, CI and folders full of photos.
import { execFileSync } from 'node:child_process'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import { cleanBmff, scanBmff } from '../src/engine/bmff.ts'
import { cleanImage, scanImage } from '../src/engine/image.ts'
import { cleanOffice, scanOffice } from '../src/engine/office.ts'
import { sniff, type Format } from '../src/engine/sniff.ts'
import { cleanText, scanText } from '../src/engine/text.ts'
import type { Bytes, Finding } from '../src/engine/types.ts'

const USAGE = `unsaid check [--staged] [files...]   list what the files give away; exit 1 if anything is serious or personal
unsaid clean files...                write a clean copy next to each file, named *-clean.*

PDFs and text inside pictures need the app: this command does not look at pixels.`

const scanners: Partial<Record<Format, (b: Bytes) => Promise<Finding[]>>> = { image: scanImage, bmff: scanBmff, office: scanOffice, text: scanText }
const none: ReadonlySet<string> = new Set()
const cleaners: Partial<Record<Format, (b: Bytes) => Promise<Bytes>>> = { image: cleanImage, bmff: cleanBmff, office: (b) => cleanOffice(b, none), text: (b) => cleanText(b, none) }

const [command, ...rest] = process.argv.slice(2)
const staged = rest.includes('--staged')
const git = (...a: string[]) => execFileSync('git', a, { maxBuffer: 1 << 30 })
const files = staged ? git('diff', '--cached', '--name-only', '-z', '--diff-filter=ACMR').toString().split('\0').filter(Boolean) : rest.filter((f) => !f.startsWith('-'))
if (!['check', 'clean'].includes(command) || (staged && command === 'clean') || (!files.length && !staged)) {
  console.error(USAGE)
  process.exit(2)
}

// Secrets must not end up in terminal history or CI logs.
const hide = (f: Finding) => (f.kind === 'secret' || f.kind === 'private-key' ? `${f.evidence.slice(0, 4)}… (${f.evidence.length} characters)` : f.evidence)
let bad = false, failed = false
for (const file of files) {
  try {
    if (!staged && !(await stat(file)).isFile()) throw new Error('Not a file.')
    // A hook has to judge what is being committed, which can differ from the file on disk.
    const bytes: Bytes = new Uint8Array(staged ? git('show', `:${file}`) : await readFile(file))
    if (staged && !bytes.length) continue
    const format = sniff(bytes), scan = scanners[format]
    if (!scan) throw new Error('PDFs need the app.')
    const print = (list: Finding[]) => list.forEach((f) => console.log(`  ${f.severity.padEnd(6)} ${f.title}: ${hide(f)}${f.where ? ` (${f.where})` : ''}`))
    if (command === 'check') {
      const found = await scan(bytes)
      if (found.length) { console.log(file); print(found) }
      bad ||= found.some((f) => f.severity !== 'low')
    } else {
      const out = await cleaners[format]!(bytes), left = await scan(out), ext = extname(file)
      const to = join(dirname(file), `${basename(file, ext)}-clean${ext}`)
      await writeFile(to, out, { flag: 'wx' })
      console.log(`${to}${left.length ? ', but these are still in it:' : ''}`)
      print(left)
      bad ||= left.length > 0
    }
  } catch (e) {
    // Binaries of other kinds are normal in a commit, so a hook only mentions them.
    console.error(`${file}: ${(e as Error).message}`)
    failed ||= !staged
  }
}
process.exit(failed ? 2 : bad ? 1 : 0)
