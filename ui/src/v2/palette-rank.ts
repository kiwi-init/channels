import { fold } from "~/kit/fold"

const LOOSE = 3

const wordStart = (hay: string, at: number): boolean => at === 0 || !/[\p{L}\p{N}]/u.test(hay[at - 1] ?? "")

export function fuzzy(text: string, query: string): number | null {
  const hay = fold(text)
  const q = fold(query)
  const at = hay.indexOf(q)
  if (at >= 0) return (wordStart(hay, at) ? 3000 : 2000) - Math.min(at, 999)
  let first = -1
  let from = 0
  for (const ch of q) {
    const i = hay.indexOf(ch, from)
    if (i < 0) return null
    if (first < 0) first = i
    from = i + 1
  }
  const span = from - first
  return span <= q.length * LOOSE ? 1000 - span : null
}

export function ranked<T extends { group: string; text: string; note?: string }>(items: readonly T[], query: string): T[] {
  const scored = items.flatMap((item, i) => {
    const score = fuzzy(`${item.text} ${item.note ?? ""}`, query)
    return score === null ? [] : [{ item, i, score }]
  })
  const best = new Map<string, { score: number; i: number }>()
  for (const s of scored) {
    const was = best.get(s.item.group)
    if (!was) best.set(s.item.group, { score: s.score, i: s.i })
    else if (s.score > was.score) was.score = s.score
  }
  const groupOf = (s: { item: T }) => best.get(s.item.group)!
  return scored.sort((a, b) => groupOf(b).score - groupOf(a).score || groupOf(a).i - groupOf(b).i || b.score - a.score || a.i - b.i).map((s) => s.item)
}
