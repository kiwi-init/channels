interface Edit {
  at: number
  text: string
}

interface OwnLine {
  versions: Set<string>
  corrected: Edit | null
}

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
