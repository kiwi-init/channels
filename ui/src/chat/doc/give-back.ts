type Take = (block: string) => boolean

const takers = new Set<Take>()
const removers = new Set<Take>()
const readers = new Set<() => void>()

export function onGiveBack(take: Take): () => void {
  takers.add(take)
  return () => void takers.delete(take)
}

export function giveBackBlock(block: string): boolean {
  return [...takers].map((take) => take(block)).includes(true)
}

export function onTakeOut(take: Take): () => void {
  removers.add(take)
  return () => void removers.delete(take)
}

export function takeOutBlock(block: string): boolean {
  return [...removers].map((take) => take(block)).includes(true)
}

export function onDocChange(read: () => void): () => void {
  readers.add(read)
  return () => void readers.delete(read)
}

export function docChanged(): void {
  for (const read of readers) read()
}
