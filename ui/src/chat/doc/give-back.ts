type Take = (block: string) => boolean

const takers = new Set<Take>()

export function onGiveBack(take: Take): () => void {
  takers.add(take)
  return () => void takers.delete(take)
}

export function giveBackBlock(block: string): boolean {
  return [...takers].map((take) => take(block)).includes(true)
}
