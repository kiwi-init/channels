interface Edit {
  at: number
  text: string
}

interface OwnLine {
  words: string
  corrected: Edit | null
}

const lines = new Map<string, OwnLine>()

export const linePosted = (block: string, words: string): unknown => lines.has(block) || lines.set(block, { words, corrected: null })

export const wordsPosted = (block: string): string | undefined => lines.get(block)?.words

export const isCorrected = (block: string, edit: Edit): boolean => {
  const last = lines.get(block)?.corrected
  return last?.at === edit.at && last.text === edit.text
}

export const lineCorrected = (block: string, { at, text }: Edit): void => {
  const line = lines.get(block)
  if (line) line.corrected = { at, text }
}
