import { attached, drafts, useGivenBack } from "~/chat/drafts"
import { linesShown, type Stashed, useStash } from "~/chat/stash"

export type Row = Stashed & { from: string; files: readonly string[] }

export const DRAFT_ROW = "draft"

export function draftRow(from: string): Row | undefined {
  const [text, files] = [drafts.get(from) ?? "", (attached.get(from) ?? []).map((f) => f.name)]
  return text.trim() || files.length ? { id: DRAFT_ROW, from, text, at: drafts.savedAt(from), files } : undefined
}

const linesOf = (from: string): Row[] => linesShown(from).map((line) => ({ ...line, from, files: [] }))

export const rowsOf = (key: string, older: string | null): Row[] =>
  older === null ? linesOf(key) : [...linesOf(key), ...[draftRow(older)].filter((row) => row !== undefined), ...linesOf(older)].sort((a, b) => b.at - a.at)

export function useRows(key: string, older: string | null) {
  const { add } = useStash(key)
  useGivenBack(older ?? key)
  return { list: rowsOf(key, older), add }
}
