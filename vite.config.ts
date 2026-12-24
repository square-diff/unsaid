import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { svelte } from '@sveltejs/vite-plugin-svelte'
import { defineConfig, type Plugin } from 'vite'

// connect-src 'self' is needed to load the text-recognition engine; there is no server side to receive anything.
const CSP = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; img-src 'self' blob: data:; font-src 'self' data:; connect-src 'self'; worker-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'none'"

const csp: Plugin = {
  name: 'csp',
  apply: 'build',
  transformIndexHtml: () => [{ tag: 'meta', attrs: { 'http-equiv': 'Content-Security-Policy', content: CSP }, injectTo: 'head-prepend' }],
}

/** Lists every built file in the service worker, so the app keeps working with the network off. */
const offline: Plugin = {
  name: 'offline',
  apply: 'build',
  closeBundle() {
    const files = readdirSync('dist', { recursive: true, withFileTypes: true })
      .filter((f) => f.isFile() && !/^(?:sw\.js|_headers|LICENSE.*|.*\.map)$/.test(f.name))
      .map((f) => `${f.parentPath}/${f.name}`.replace(/^dist\//, '')).sort()
    const version = createHash('sha256').update(files.map((f) => f + createHash('sha256').update(readFileSync(`dist/${f}`)).digest('hex')).join()).digest('hex').slice(0, 12)
    writeFileSync('dist/sw.js', readFileSync('src/sw.js', 'utf8').replace('__VERSION__', version).replace('["__FILES__"]', JSON.stringify(['./', ...files.filter((f) => f !== 'index.html')])))
  },
}

export default defineConfig({ base: './', plugins: [svelte(), csp, offline], build: { target: 'es2023', chunkSizeWarningLimit: 900, modulePreload: { polyfill: false } } })
