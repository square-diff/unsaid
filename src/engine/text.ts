import type { Bytes, Finding } from './types.ts'
import { detect, type Match } from './detect.ts'

export const matchId = (m: Pick<Match, 'kind' | 'value'>) => `${m.kind}:${m.value}`

/** One finding per distinct value, however often it occurs. */
export function toFindings(matches: readonly Match[]): Finding[] {
  const byId = new Map<string, { f: Finding; n: number }>()
  for (const m of matches) {
    const id = matchId(m), seen = byId.get(id)
    if (seen) seen.n++
    else byId.set(id, { n: 1, f: { id, kind: m.kind, severity: m.severity, title: m.title, evidence: m.value.slice(0, 300), fix: m.kind === 'invisible-text' ? 'always' : 'choice' } })
  }
  return [...byId.values()].map(({ f, n }) => (n > 1 ? { ...f, where: `${n} times` } : f))
}

export const LABELS: Record<string, string> = {
  'private-key': 'KEY', secret: 'SECRET', email: 'EMAIL', iban: 'IBAN', card: 'CARD', aadhaar: 'AADHAAR', pan: 'PAN', ssn: 'SSN',
  ifsc: 'IFSC', account: 'ACCOUNT', phone: 'PHONE', dob: 'DATE', coordinates: 'PLACE', mac: 'DEVICE', ip: 'IP', username: 'USER', word: 'NAME',
}

export interface Masked { text: string; originals: Map<string, string> }

/** Swaps every sensitive value for a stable name such as [EMAIL_1], so the text still makes sense to a reader or an AI. */
export function mask(text: string, keep: ReadonlySet<string> = new Set(), words: readonly string[] = []): Masked {
  const originals = new Map<string, string>(), names = new Map<string, string>(), counts = new Map<string, number>()
  // Removing one value can bring two halves of another together, so go round until nothing is left.
  for (let pass = 0; pass < 5; pass++) {
    const hits = detect(text, words).filter((m) => !keep.has(matchId(m)))
    if (!hits.length) break
    let out = '', at = 0
    for (const m of hits) {
      out += text.slice(at, m.start)
      at = m.end
      if (m.kind === 'invisible-text') continue
      const id = matchId(m)
      let name = names.get(id)
      if (!name) {
        const label = LABELS[m.kind] ?? 'HIDDEN'
        let n = counts.get(label) ?? 0
        do name = `[${label}_${++n}]`; while (text.includes(name))
        counts.set(label, n)
        names.set(id, name)
        originals.set(name, m.value)
      }
      out += name
    }
    text = out + text.slice(at)
  }
  return { text, originals }
}

/** Puts the real values back. Tolerates a reply that dropped the brackets, escaped them or changed the case. */
export function unmask(reply: string, originals: ReadonlyMap<string, string>): string {
  return reply.replace(/\\?\[?(?<![A-Za-z0-9])([A-Za-z]+)\\?_(\d+)(?![A-Za-z0-9])\\?\]?/g, (whole, label: string, n: string) => originals.get(`[${label.toUpperCase()}_${n}]`) ?? whole)
}

export function decodeText(bytes: Uint8Array): { text: string; encoding: string } {
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8'
  try {
    return { text: new TextDecoder(encoding, { fatal: true }).decode(bytes), encoding }
  } catch {
    return { text: new TextDecoder('windows-1252').decode(bytes), encoding: 'windows-1252' }
  }
}

export const scanText = async (bytes: Bytes, words: readonly string[] = []) => toFindings(detect(decodeText(bytes).text, words))

/** Always writes UTF-8. */
export const cleanText = async (bytes: Bytes, keep: ReadonlySet<string>, words: readonly string[] = []) =>
  new TextEncoder().encode(mask(decodeText(bytes).text, keep, words).text)
