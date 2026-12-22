type Take = (block: string) => void

const takers = new Set<Take>()
const removers = new Set<Take>()

export function onGiveBack(take: Take): () => void {
  takers.add(take)
  return () => void takers.delete(take)
}

export function giveBackBlock(block: string): void {
  for (const take of takers) take(block)
}

export function onTakeOut(take: Take): () => void {
  removers.add(take)
  return () => void removers.delete(take)
}

export function takeOutBlock(block: string): void {
  for (const take of removers) take(block)
}
