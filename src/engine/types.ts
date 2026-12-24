export type Severity = 'high' | 'medium' | 'low'

/** Normalised to the page: every value is 0..1, origin top left. */
export interface Box { page: number; x: number; y: number; w: number; h: number }

export interface Finding {
  /** Stable for the same bytes, unique within one scan. */
  id: string
  /** Machine name, kebab-case: 'gps', 'device', 'deleted-text', 'email', 'secret'... */
  kind: string
  severity: Severity
  /** Plain words a non-technical person understands: "Where it was taken". */
  title: string
  /** The actual thing that leaks, as readable text. */
  evidence: string
  /** "Page 2", "Sheet Costs". */
  where?: string
  /**
   * 'always' hidden baggage: clean() always removes it.
   * 'choice' visible content that looks sensitive: clean() removes it unless its id is in `keep`.
   * 'manual' we can see it but cannot remove it safely: the person has to act.
   */
  fix: 'always' | 'choice' | 'manual'
  boxes?: Box[]
  /** What is written under each box, when it can't be seen. */
  under?: string[]
}

export type Bytes = Uint8Array<ArrayBuffer>

/** Every format module exports these two. Both throw Error with a readable message on corrupt input. */
export type ScanFn = (bytes: Bytes) => Promise<Finding[]>
export type CleanFn = (bytes: Bytes, keep: ReadonlySet<string>) => Promise<Bytes>
