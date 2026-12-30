import type { Message as Wire } from "@kiwi/core/protocol.ts"
import { thawed, type Frozen } from "@kiwi/core/state.ts"

const ascending = (list: readonly Wire[]): boolean => list.every((m, i) => i === 0 || (list[i - 1]?.seq ?? 0) < m.seq)

export const startsLate = (reach: readonly Wire[], shown: readonly Wire[]): boolean => Math.min(reach[0]?.seq ?? Infinity, shown[0]?.seq ?? 1) > 1

export function withReach(reach: readonly Wire[], shown: readonly Wire[], asks: Frozen<readonly Wire[]>): readonly Wire[] {
  const first = shown[0]?.seq ?? Infinity
  const older = reach.filter((m) => m.seq < first)
  const missing = asks.filter((m) => !shown.some((s) => s.seq === m.seq))
  if (!older.length && !missing.length) return shown
  if (!missing.length && ascending(older) && ascending(shown)) return [...older, ...shown]
  const bySeq = new Map<number, Wire>()
  for (const m of older) bySeq.set(m.seq, m)
  for (const m of missing) bySeq.set(m.seq, thawed<Wire>(m))
  for (const m of shown) bySeq.set(m.seq, m)
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq)
}
