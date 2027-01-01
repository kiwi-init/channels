interface Edit {
  at: number
  text: string
}

interface OwnLine {
  versions: Set<string>
  corrected: Edit | null
}

interface Numbered {
  block: string
  seq: number
}

export const OWN_LINES_KEY = "kiwi:own-lines"
const MOST_KEPT = 500

const lines = new Map<string, OwnLine>()

export const linePosted = (block: string, words: string): unknown => lines.has(block) || lines.set(block, { versions: new Set([words]), corrected: null })

export const isPostedHere = (block: string): boolean => lines.has(block)

export const isVersion = (block: string, words: string): boolean => lines.get(block)?.versions.has(words) ?? false

export const isCorrected = (block: string, edit: Edit): boolean => {
  const last = lines.get(block)?.corrected
  return last?.at === edit.at && last.text === edit.text
}

export const lineCorrected = (block: string, { at, text }: Edit): void => {
  const line = lines.get(block)
  if (!line) return
  line.corrected = { at, text }
  line.versions.add(text)
}

export const lineRefused = (block: string, edit: Edit): void => {
  const line = lines.get(block)
  if (line && isCorrected(block, edit)) line.corrected = null
}

const isNumbered = (v: unknown): v is Numbered => typeof v === "object" && v !== null && "block" in v && typeof v.block === "string" && "seq" in v && typeof v.seq === "number"

let last: { raw: string | null; kept: readonly Numbered[] } = { raw: null, kept: [] }

export function numberedLines(): readonly Numbered[] {
  try {
    const raw = localStorage.getItem(OWN_LINES_KEY)
    if (raw === last.raw) return last.kept
    last = { raw, kept: [] }
    const all: unknown = JSON.parse(raw ?? "[]")
    if (Array.isArray(all)) last = { raw, kept: all.filter(isNumbered) }
    return last.kept
  } catch {
    // Storage is off, or something else wrote here: no line is known from before.
    return []
  }
}

export function lineNumbered(block: string, seq: number): void {
  const others = numberedLines().filter((line) => line.block !== block)
  try {
    localStorage.setItem(OWN_LINES_KEY, JSON.stringify([...others, { block, seq }].slice(-MOST_KEPT)))
  } catch {
    // Storage is off or full: a deletion still reaches this line while its message is loaded.
  }
}
