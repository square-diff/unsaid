import type { Severity } from './types.ts'

/** Something sensitive found in plain text, as a [start, end) range of UTF-16 offsets. */
export interface Match { start: number; end: number; kind: string; severity: Severity; title: string; value: string }

interface Rule {
  kind: string
  severity: Severity
  title: string
  re: RegExp
  /** Capture group holding the sensitive part. Default: whole match. */
  group?: number
  ok?: (value: string, text: string, start: number) => boolean
}

const digits = (s: string) => s.replace(/\D/g, '')

function luhn(s: string): boolean {
  const d = digits(s)
  if (/^(\d)\1+$/.test(d)) return false
  let sum = 0
  for (let i = 0; i < d.length; i++) {
    let n = +d[d.length - 1 - i]
    if (i % 2) n = n > 4 ? n * 2 - 9 : n * 2
    sum += n
  }
  return sum % 10 === 0
}

function iban(s: string): boolean {
  const c = s.replace(/\s/g, '').toUpperCase()
  if (c.length < 15 || c.length > 34) return false
  const num = (c.slice(4) + c.slice(0, 4)).replace(/[A-Z]/g, (l) => String(l.charCodeAt(0) - 55))
  let r = 0
  for (const ch of num) r = (r * 10 + +ch) % 97
  return r === 1
}

/** Verhoeff checksum, used by Aadhaar. Built from the dihedral group D5 rather than printed tables. */
function verhoeff(s: string): boolean {
  const mul = (a: number, b: number) => a < 5 ? (b < 5 ? (a + b) % 5 : 5 + ((a + b) % 5)) : b < 5 ? 5 + ((a - b + 5) % 5) : (a - b + 5) % 5
  const p = [1, 5, 7, 6, 2, 8, 3, 0, 9, 4]
  let c = 0
  ;[...digits(s)].reverse().forEach((ch, i) => {
    let n = +ch
    for (let k = 0; k < i % 8; k++) n = p[n]
    c = mul(c, n)
  })
  return c === 0
}

export function entropy(s: string): number {
  const n = new Map<string, number>()
  for (const c of s) n.set(c, (n.get(c) ?? 0) + 1)
  let h = 0
  for (const v of n.values()) h -= (v / s.length) * Math.log2(v / s.length)
  return h
}

const near = (text: string, start: number, re: RegExp) => re.test(text.slice(Math.max(0, start - 48), start))
const words = /^(?:x+|\*+|\.+|<.*>|\$\{.*\}|\$\(.*|%[A-Z_]+%|\{\{.*|(?:your|my|the|example|changeme|change_me|placeholder|redacted|null|none|undefined|true|false|string|password|secret|token|process\.env|os\.environ|import\.meta)\b.*)$/i
const placeholder = { test: (v: string) => words.test(v) || /^\$[A-Z_][A-Z0-9_]*$/.test(v) }

// Order is priority: when two rules overlap, the earlier one wins.
const RULES: Rule[] = [
  { kind: 'private-key', severity: 'high', title: 'Private key', re: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----|$)/g },
  { kind: 'secret', severity: 'high', title: 'Password in a link', re: /\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s:/@'"<>]{0,200}:([^\s/@'"<>]{1,400})@/gi, group: 1, ok: (v) => !placeholder.test(v) },
  { kind: 'secret', severity: 'high', title: 'AWS access key', re: /\b(?:AKIA|ASIA|ABIA|ACCA)[A-Z2-7]{16}\b/g },
  { kind: 'secret', severity: 'high', title: 'GitHub token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{30,255}|github_pat_[A-Za-z0-9_]{40,255})\b/g },
  { kind: 'secret', severity: 'high', title: 'GitLab token', re: /\bgl(?:pat|dt|rt|cbt|ptt)-[A-Za-z0-9_-]{18,}/g },
  { kind: 'secret', severity: 'high', title: 'Anthropic key', re: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
  { kind: 'secret', severity: 'high', title: 'API key', re: /\bsk-(?:proj-|svcacct-|admin-|or-v1-)?[A-Za-z0-9_-]{20,}/g, ok: (v) => /\d/.test(v) },
  { kind: 'secret', severity: 'high', title: 'Stripe key', re: /\b(?:sk|rk|whsec)_(?:live_|test_)?[A-Za-z0-9]{20,}/g },
  { kind: 'secret', severity: 'high', title: 'Slack token', re: /\bxox[abeoprs]-[A-Za-z0-9-]{10,}|https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/]{20,}/g },
  { kind: 'secret', severity: 'high', title: 'Google key', re: /\bAIza[A-Za-z0-9_-]{35}|\bya29\.[A-Za-z0-9_-]{20,}|\bGOCSPX-[A-Za-z0-9_-]{20,}/g },
  { kind: 'secret', severity: 'high', title: 'Access token', re: /\b(?:hf_[A-Za-z0-9]{30,}|npm_[A-Za-z0-9]{36}|pypi-[A-Za-z0-9_-]{50,}|dop_v1_[a-f0-9]{64}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}|\d{8,10}:AA[A-Za-z0-9_-]{33})/g },
  { kind: 'secret', severity: 'high', title: 'Login token (JWT)', re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g },
  { kind: 'secret', severity: 'high', title: 'Login token', re: /\b(?:Bearer|Basic)\s{1,4}([A-Za-z0-9+/_.~-]{16,}=*)/g, group: 1, ok: (v) => /[\d+/=]/.test(v) || entropy(v) > 3.5 },
  {
    kind: 'secret', severity: 'high', title: 'Password or key', group: 1,
    re: /(?:pass(?:word|wd|phrase|code)?|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|encryption[_-]?key|credentials?)["'\]]{0,3}[ \t]{0,9}(?:[:=]|=>|:=|\bis\b)[ \t]{0,9}["'`]?([^\s"'`,;]{6,})/gi,
    ok: (v) => !placeholder.test(v) && !/[({[]/.test(v) && (/[^A-Za-z.]/.test(v) || entropy(v) > 3.2),
  },
  // Written for people: "Password: Sunshine", a passphrase of several words, or the value on the line below.
  { kind: 'secret', severity: 'high', title: 'Password or key', group: 1, re: /(?:^|[\n.,;(] ?|\b(?:wifi|wi-fi|login|admin|root|my|the|temp(?:orary)?|new|old|default) )(?:Pass(?:word|phrase|code)|PASSWORD|password|passphrase|passcode|pwd)[ \t]{0,3}:[ \t]{0,3}\n?[ \t]{0,3}((?:"[^"\n]{4,80}"|[^\s"'`<>{}()[\],;]{4,80}(?:(?:[ ][a-z0-9-]{2,20}){1,7}(?=[ \t]*(?:\n|$)))?))(?=[ \t]*(?:[.,;)]|\n|$))/g, ok: (v) => !placeholder.test(v) && !/^(?:str|bool|int|number|any|required|optional|text|hidden|incorrect|wrong|invalid|forgotten|reset)$|\b(?:will|see|share[ds]?|sent|ask|must|same|below|above|separately|again|is|are|was|to|by|at|via|help)\b/i.test(v) },
  { kind: 'secret', severity: 'high', title: 'PIN', group: 1, re: /\bPIN(?: code| number)?[ \t]{0,3}(?:[:=]|is)?[ \t]{0,3}(\d{4,8})\b/g },
  { kind: 'email', severity: 'medium', title: 'Email address', re: /[A-Z0-9](?:[A-Z0-9._%+-]{0,63})@(?:[A-Z0-9](?:[A-Z0-9-]{0,62})\.){1,8}[A-Z]{2,24}\b/gi, ok: (v) => !/@(?:[^@]*\.)?example\.(?:com|org|net)$|\.(?:png|jpe?g|gif|svg|webp)$/i.test(v) },
  { kind: 'iban', severity: 'high', title: 'Bank account (IBAN)', re: /\b[A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]{4}){2,7}(?:[ ]?[A-Z0-9]{1,3})?\b/gi, ok: iban },
  { kind: 'card', severity: 'high', title: 'Payment card', re: /(?<![\d.-])(?:[2-6]\d{3}(?:[ .\n-]?\d{4}){3}(?:[ .-]?\d{3})?|3[47]\d{2}[ .\n-]?\d{6}[ .\n-]?\d{5})(?![\d-])/g, ok: luhn },
  { kind: 'aadhaar', severity: 'high', title: 'Aadhaar number', re: /(?<![\d-])[2-9]\d{3}([ -]?)\d{4}\1\d{4}(?![\d-])/g, ok: verhoeff },
  { kind: 'pan', severity: 'high', title: 'PAN (Indian tax ID)', re: /\b[A-Z]{3}[ABCFGHJLPT][A-Z]\d{4}[A-Z]\b/g },
  { kind: 'ssn', severity: 'high', title: 'US Social Security number', re: /(?<![\d-])(?!000|666|9)\d{3}-(?!00)\d{2}-(?!0000)\d{4}(?![\d-])/g },
  { kind: 'ifsc', severity: 'low', title: 'Bank branch code', re: /\b[A-Z]{4}0[A-Z0-9]{6}\b/g, ok: (v, t, s) => near(t, s, /ifsc|bank|branch|neft|rtgs/i) },
  { kind: 'account', severity: 'high', title: 'Account or ID number', group: 1, re: /\b(?:account|acct|a\/c|passport|licen[cs]e|policy|member(?:ship)?|patient|mrn|nhs|tax|national insurance|ssn|aadhaar)(?:\s{1,3}(?:number|no|num|id))?\.?\s{0,4}(?:[:#=]|\bis\b)?\s{0,4}#?\s?([A-Z]{0,3}[ -]?\d[\dA-Z -]{4,18}\d)\b/gi },
  { kind: 'phone', severity: 'medium', title: 'Phone number', re: /(?<![\w.+-])(?:\+\d{1,3}[ .-]?(?:\(\d{1,4}\)[ .-]?)?\d(?:[ .-]?\d){6,12}|\(\d{3}\)[ .-]?\d{3}[ .-]?\d{4}|\d{3}[.-]\d{3}[.-]\d{4}|[6-9]\d{4}[ -]\d{5}|0\d{4} \d{6}|0\d{3} \d{3} \d{4})(?![\w-]|\.\d)/g },
  { kind: 'phone', severity: 'medium', title: 'Phone number', group: 1, re: /\b(?:phone|mobile|cell|tel|call|whatsapp|contact)\b[^\d+\n]{0,12}(\d(?:[ .-]?\d){9,11})\b/gi },
  { kind: 'phone', severity: 'medium', title: 'Phone number', re: /(?<![\w.+#=/:-])(?:[6-9]\d{9}|[2-9]\d{2}[2-9]\d{6})(?![\w-]|\.\d)/g, ok: (v, t, s) => !near(t, s, /(?:\bid|order|invoice|ref|ticket|time(?:stamp)?|epoch|at|ts|isbn|sku|port|size|bytes|count)\W{0,4}$/i) },
  { kind: 'dob', severity: 'medium', title: 'Date of birth', group: 1, re: /\b(?:d\.?o\.?b\.?|date of birth|born(?: on)?|birth ?date|birthday)\b\s{0,4}[:=-]?\s{0,4}(\d{1,4}[/. -]\w{1,9}[/. -]\d{1,4}|[A-Z][a-z]{2,8} \d{1,2},? \d{4})/gi },
  { kind: 'coordinates', severity: 'high', title: 'Map coordinates', re: /(?<![\d.])-?(?:[1-8]?\d|90)\.\d{4,},\s*-?(?:1[0-7]\d|\d{1,2}|180)\.\d{4,}(?![\d.])/g, ok: (v, t, s) => /\.\d{4,}\D+\.?\d*\.\d{4,}/.test(v) && (/^-?\d+\.\d{4,7},\s*-?\d+\.\d{4,7}$/.test(v) && !/^3\.14159/.test(v) || near(t, s, /lat|lon|gps|location|coord/i)) },
  { kind: 'mac', severity: 'low', title: 'Device address (MAC)', re: /(?<![0-9a-f:])(?!(?:00:){5}00|(?:ff:){5}ff)[0-9a-f]{2}(?::[0-9a-f]{2}){5}(?![0-9a-f:])/gi, ok: (v) => /[a-f]/i.test(v) || !/^[0-2]\d(?::[0-5]\d){2}/.test(v) },
  {
    kind: 'ip', severity: 'low', title: 'IP address', re: /(?<![\d.])(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?![\d.])/g,
    ok: (v, t, s) => !/^(?:0\.|127\.|255\.|192\.0\.2\.|198\.51\.100\.|203\.0\.113\.)/.test(v) && !near(t, s, /(?:version|\bv|release|build|node|chrome|firefox)[ :=/]*$/i),
  },
  { kind: 'username', severity: 'medium', title: 'Your computer username', group: 1, re: /(?:\/Users\/|\/home\/|[A-Z]:\\+Users\\+)([^\s/\\"'<>:|?*]{2,40})/g, ok: (v) => !/^(?:Shared|Public|Default|user|username|runner|node|ubuntu|vscode|you)$/i.test(v) },
]

const INVISIBLE = /[\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\u3164\uFEFF\uFFA0\uFFF9-\uFFFB]|[\u{E0000}-\u{E0FFF}]|[\u{FE00}-\u{FE0F}\u{E0100}-\u{E01EF}]/gu

const INVISIBLE_RUN = new RegExp(`(?:${INVISIBLE.source})+`, 'gu')

/** Tag characters (U+E0020..7E) and variation selectors can carry a whole hidden message. Decode it if so. */
export function decodeHidden(run: string): string {
  let tags = ''
  const vs: number[] = []
  for (const ch of run) {
    const c = ch.codePointAt(0)!
    if (c >= 0xe0020 && c <= 0xe007e) tags += String.fromCharCode(c - 0xe0000)
    else if (c >= 0xfe00 && c <= 0xfe0f) vs.push(c - 0xfe00)
    else if (c >= 0xe0100 && c <= 0xe01ef) vs.push(c - 0xe0100 + 16)
  }
  if (tags) return tags
  if (vs.length > 3) return new TextDecoder().decode(new Uint8Array(vs))
  return ''
}

/** Runs of characters nobody can see. Leaves emoji joiners, flags and script-shaping joiners alone. */
export function findInvisible(text: string): Match[] {
  const out: Match[] = []
  for (const m of text.matchAll(INVISIBLE_RUN)) {
    const run = m[0], start = m.index, end = start + run.length
    const before = text.slice(0, start).match(/.$/su)?.[0] ?? '', after = text.slice(end).match(/^./su)?.[0] ?? ''
    const emoji = /\p{Extended_Pictographic}|\p{Emoji_Modifier}|\p{Regional_Indicator}|[#*0-9\u20E3]/u
    if (/^\uFE0F?\u200D?$/.test(run) && (emoji.test(before) || emoji.test(after))) continue
    if (/^[\uFE00-\uFE0F]$/.test(run) && /[^\x00-\x7F]/.test(before)) continue
    // Region flags (Scotland, Wales...) are a black flag, at most six tags, then cancel.
    if (before === '\u{1F3F4}' && /^[\u{E0061}-\u{E007A}\u{E0030}-\u{E0039}]{3,6}\u{E007F}$/u.test(run)) continue
    if (/^[\u200C\u200D]$/.test(run) && /[\p{Script=Arabic}\p{Script=Devanagari}\p{Script=Bengali}\p{Script=Gurmukhi}\p{Script=Gujarati}\p{Script=Oriya}\p{Script=Tamil}\p{Script=Telugu}\p{Script=Kannada}\p{Script=Malayalam}\p{Script=Sinhala}\p{Script=Khmer}\p{Script=Mongolian}]/u.test(before)) continue
    if (/^[\u200E\u200F]$/.test(run) && /[\p{Script=Arabic}\p{Script=Hebrew}]/u.test(text)) continue
    if (run === '\uFEFF' && start === 0) continue
    const msg = decodeHidden(run), n = [...run].length
    const bidi = /[\u202A-\u202E\u2066-\u2069]/.test(run)
    out.push({
      start, end, kind: 'invisible-text', severity: msg ? 'high' : bidi ? 'medium' : 'low',
      title: msg ? 'Hidden message in invisible characters' : bidi ? 'Characters that reorder text on screen' : 'Invisible characters',
      value: msg || `${n} invisible character${n > 1 ? 's' : ''} (${[...new Set([...run].map((c) => 'U+' + c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')))].slice(0, 4).join(', ')})`,
    })
  }
  return out
}

/** Word and PDFs write numbers with special dashes, spaces and digits. Swaps them one for one, so positions stay right. */
export const plain = (s: string) => s
  .replace(/[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g, '-')
  .replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, ' ')
  .replace(/[\uFF01-\uFF5E]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
  .replace(/[\u0660-\u0669\u06F0-\u06F9\u0966-\u096F\u09E6-\u09EF]/g, (c) => String((c.charCodeAt(0) & 0xf) - (/[\u0966-\u096F\u09E6-\u09EF]/.test(c) ? 6 : 0)))

/** Finds sensitive values in text. Results are sorted and never overlap. */
export function detect(text: string, extraWords: readonly string[] = []): Match[] {
  const found: Match[] = findInvisible(text)
  const used = new Uint8Array(text.length)
  for (const f of found) used.fill(1, f.start, f.end)
  const taken = (s: number, e: number) => used.subarray(s, e).includes(1)
  const add = (m: Match) => { found.push(m); used.fill(1, m.start, m.end) }
  for (const word of extraWords) {
    if (!word.trim()) continue
    const re = new RegExp(word.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+'), 'giu')
    for (const m of text.matchAll(re)) {
      const start = m.index, end = start + m[0].length
      if (!taken(start, end)) add({ start, end, kind: 'word', severity: 'high', title: 'Your own word', value: m[0] })
    }
  }
  const ascii = plain(text)
  for (const rule of RULES) {
    rule.re.lastIndex = 0 // exec on the shared pattern: matchAll would copy it for every cell of a spreadsheet
    for (let m; (m = rule.re.exec(ascii)); ) {
      const value = m[rule.group ?? 0]
      if (!value) continue
      const start = m.index + (rule.group ? m[0].lastIndexOf(value) : 0), end = start + value.length
      if (/^\[[A-Z]+_\d+\]/.test(value)) continue // one of our own placeholders
      if (rule.ok && !rule.ok(value, ascii, start)) continue
      if (taken(start, end)) continue
      add({ start, end, kind: rule.kind, severity: rule.severity, title: rule.title, value: text.slice(start, end) })
    }
  }
  // A password spotted next to "password:" is just as secret where it stands alone further down.
  const inContext = new Map(found.filter((f) => /^(?:secret|account|username)$/.test(f.kind) && f.value.length > 3).map((f) => [f.value, f]))
  if (inContext.size) {
    const any = [...inContext.keys()].sort((a, b) => b.length - a.length).map((v) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')
    for (const m of text.matchAll(new RegExp(`(?<![\\p{L}\\p{N}])(?:${any})(?![\\p{L}\\p{N}])`, 'gu'))) {
      const start = m.index, end = start + m[0].length
      if (!taken(start, end)) add({ ...inContext.get(m[0])!, start, end })
    }
  }
  return found.sort((a, b) => a.start - b.start)
}
