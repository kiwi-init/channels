interface Edit {
  at: number
  text: string
}

interface OwnLine {
  versions: Set<string>
  corrected: Edit | null
}

interface Kept {
  block: string
  seq: number | null
  corrected: number | null
}

export const OWN_LINES_KEY = "kiwi:own-lines"
const MOST_KEPT = 500

const lines = new Map<string, OwnLine>()
let last: { raw: string | null; kept: readonly Kept[] } = { raw: null, kept: [] }

const isNumberOrNull = (v: unknown): v is number | null => v === null || typeof v === "number"

const isKept = (v: unknown): v is Kept =>
  typeof v === "object" && v !== null && "block" in v && typeof v.block === "string" && "seq" in v && isNumberOrNull(v.seq) && "corrected" in v && isNumberOrNull(v.corrected)

function stored(): string | null {
  try {
    return localStorage.getItem(OWN_LINES_KEY)
  } catch {
    // Storage is off: what this window remembers is all there is.
    return last.raw
  }
}

function parsed(raw: string | null): readonly Kept[] {
  try {
    const all: unknown = JSON.parse(raw ?? "[]")
    return Array.isArray(all) ? all.filter(isKept) : []
  } catch {
    // Something else wrote here: nothing in it is one of these lines.
    return []
  }
}

function keptLines(): readonly Kept[] {
  const raw = stored()
  if (raw !== last.raw) last = { raw, kept: parsed(raw) }
  return last.kept
}

const keptLine = (block: string): Kept | undefined => keptLines().find((k) => k.block === block)

function keep(kept: readonly Kept[]): void {
  try {
    localStorage.setItem(OWN_LINES_KEY, JSON.stringify(kept))
  } catch {
    // Storage is off or full: this window still remembers the line until it closes.
  }
  last = { raw: stored(), kept }
}

export function linePosted(block: string, words: string): void {
  if (lines.has(block)) return
  lines.set(block, { versions: new Set([words]), corrected: null })
  if (!keptLine(block)) keep([...keptLines(), { block, seq: null, corrected: null }].slice(-MOST_KEPT))
}

function changeKept(change: (line: Kept) => Kept): void {
  const was = keptLines()
  const now = was.map(change)
  if (now.some((line, i) => line !== was[i])) keep(now)
}

export function linesNumbered(seqs: ReadonlyMap<string, number>): void {
  changeKept((line) => {
    const seq = seqs.get(line.block) ?? line.seq
    return seq === line.seq ? line : { ...line, seq }
  })
}

export const numberedLines = (): { block: string; seq: number }[] => keptLines().flatMap(({ block, seq }) => (seq === null ? [] : [{ block, seq }]))

export const isPostedHere = (block: string): boolean => lines.has(block) || keptLine(block) !== undefined

export const isVersion = (block: string, words: string): boolean => lines.get(block)?.versions.has(words) ?? false

export const isCorrected = (block: string, edit: Edit): boolean => {
  const known = lines.get(block)?.corrected
  return known ? known.at === edit.at && known.text === edit.text : keptLine(block)?.corrected === edit.at
}

export const lineCorrected = (block: string, { at, text }: Edit): void => {
  if (!isPostedHere(block)) return
  const versions = lines.get(block)?.versions ?? new Set<string>()
  lines.set(block, { versions: versions.add(text), corrected: { at, text } })
  changeKept((line) => (line.block === block && line.corrected !== at ? { ...line, corrected: at } : line))
}
