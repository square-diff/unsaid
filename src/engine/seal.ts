import type { Bytes } from './types.ts'

const ROUNDS = 1_000_000

const key = async (pass: string, salt: Bytes) =>
  crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: ROUNDS },
    await crypto.subtle.importKey('raw', new TextEncoder().encode(pass.normalize('NFKC')), 'PBKDF2', false, ['deriveKey']),
    { name: 'AES-GCM', length: 256 }, false, ['encrypt'],
  )

/** 100 random bits as five groups of letters that can't be mistaken for one another. */
export function newPassphrase(): string {
  const abc = 'abcdefghjkmnpqrstuvwxyz023456789'
  const s = Array.from(crypto.getRandomValues(new Uint8Array(20)), (b) => abc[b & 31]).join('')
  return s.match(/.{4}/g)!.join('-')
}

function base64(b: Uint8Array): string {
  let s = ''
  for (let i = 0; i < b.length; i += 0x6000) s += btoa(String.fromCharCode(...b.subarray(i, i + 0x6000)))
  return s
}

// Runs inside the sealed page on the recipient's machine: no imports, no network, plain JavaScript.
const OPENER = `
const $ = (id) => document.getElementById(id)
const raw = Uint8Array.from(atob($('data').textContent.trim()), (c) => c.charCodeAt(0))
$('form').onsubmit = async (e) => {
  e.preventDefault()
  $('go').disabled = true
  $('msg').textContent = 'Opening\\u2026'
  try {
    const base = await crypto.subtle.importKey('raw', new TextEncoder().encode($('pass').value.trim().normalize('NFKC')), 'PBKDF2', false, ['deriveKey'])
    const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt: raw.subarray(0, 16), iterations: ${ROUNDS} }, base, { name: 'AES-GCM', length: 256 }, false, ['decrypt'])
    const plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: raw.subarray(16, 28) }, key, raw.subarray(28)))
    const n = new DataView(plain.buffer).getUint32(0)
    const name = new TextDecoder().decode(plain.subarray(4, 4 + n))
    const a = $('save')
    a.href = URL.createObjectURL(new Blob([plain.subarray(4 + n)], { type: 'application/octet-stream' }))
    a.download = name
    a.textContent = 'Save ' + name
    a.hidden = false
    $('form').hidden = true
    $('msg').textContent = 'Opened. Nothing was sent anywhere.'
    a.focus()
  } catch {
    $('msg').textContent = 'That passphrase doesn\\u2019t open this file. Check for typos and try again.'
    $('go').disabled = false
    $('pass').select()
  }
}
`
const STYLE = `:root{color-scheme:light dark}*{box-sizing:border-box}body{margin:0;min-height:100dvh;display:grid;place-items:center;padding:24px;font:17px/1.5 system-ui,sans-serif;background:light-dark(#e6eaee,#0c0a1d);color:light-dark(#12141c,#eceaf8)}main{width:min(420px,100%)}h1{font-size:28px;line-height:1.15;margin:0 0 8px}p{margin:0 0 20px}form{display:grid;gap:10px}form[hidden],a[hidden]{display:none}input,button,a{font:inherit;padding:14px 16px;border-radius:10px;border:1px solid light-dark(#8d95a3,#59537f);background:light-dark(#fff,#17132f);color:inherit;width:100%}button,a{background:light-dark(#12141c,#d9ff43);color:light-dark(#fff,#12141c);border:0;font-weight:600;cursor:pointer;text-decoration:none;display:block;text-align:center;overflow-wrap:anywhere}button:disabled{opacity:.6}:focus-visible{outline:3px solid light-dark(#5b3df5,#a896ff);outline-offset:2px}#msg{margin:14px 0;min-height:1.5em}`

async function hash(s: string): Promise<string> {
  return `'sha256-${base64(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))))}'`
}

/** Encrypts a file into a web page that opens itself with the passphrase, offline, in any browser. */
export async function seal(bytes: Uint8Array, name: string, passphrase: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12))
  const n = new TextEncoder().encode(name)
  const plain = new Uint8Array(4 + n.length + bytes.length)
  new DataView(plain.buffer).setUint32(0, n.length)
  plain.set(n, 4)
  plain.set(bytes, 4 + n.length)
  const box = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await key(passphrase.trim(), salt), plain))
  const all = new Uint8Array(28 + box.length)
  all.set(salt)
  all.set(iv, 16)
  all.set(box, 28)
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${await hash(OPENER)}; style-src ${await hash(STYLE)}; base-uri 'none'; form-action 'none'"><meta name="referrer" content="no-referrer"><title>Sealed file</title><style>${STYLE}</style></head><body><main><h1>This file is sealed</h1><p>Type the passphrase the sender gave you. It opens here on your device, and nothing is uploaded.</p><form id="form"><label for="pass">Passphrase</label><input id="pass" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" required autofocus><button id="go">Open the file</button></form><p id="msg" role="status"></p><a id="save" hidden></a></main><script type="application/octet-stream" id="data">${base64(all)}</script><script>${OPENER}</script></body></html>`
}
