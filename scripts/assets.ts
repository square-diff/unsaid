// Copies the PDF and text-recognition engines next to the app, so nothing is ever loaded from another site.
import { cp, mkdir, rm } from 'node:fs/promises'

const out = 'public/vendor'
await rm(out, { recursive: true, force: true })
await mkdir(`${out}/tesseract`, { recursive: true })
const pdf = 'node_modules/pdfjs-dist'
for (const d of ['cmaps', 'standard_fonts', 'iccs', 'wasm']) await cp(`${pdf}/${d}`, `${out}/pdfjs/${d}`, { recursive: true })
await cp(`${pdf}/build/pdf.worker.min.mjs`, `${out}/pdfjs/pdf.worker.min.mjs`)
await cp('node_modules/tesseract.js/dist/worker.min.js', `${out}/tesseract/worker.min.js`)
for (const v of ['-lstm', '-simd-lstm', '-relaxedsimd-lstm']) await cp(`node_modules/tesseract.js-core/tesseract-core${v}.wasm.js`, `${out}/tesseract/tesseract-core${v}.wasm.js`)
await cp('node_modules/@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz', `${out}/tesseract/eng.traineddata.gz`)
const licences = { 'pdf.js': `${pdf}/LICENSE`, 'tesseract.js': 'node_modules/tesseract.js/LICENSE.md', 'tesseract.js-core': 'node_modules/tesseract.js-core/LICENSE', 'schibsted-grotesk': 'node_modules/@fontsource-variable/schibsted-grotesk/LICENSE', 'martian-mono': 'node_modules/@fontsource-variable/martian-mono/LICENSE' }
await mkdir(`${out}/licences`)
for (const [name, from] of Object.entries(licences)) await cp(from, `${out}/licences/${name}.txt`)
