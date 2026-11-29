import type { Message as Wire } from "@kiwi/core/protocol.ts"
import { thawed, type Frozen } from "@kiwi/core/state.ts"

const SCANNED = 16

const thaws = new WeakMap<object, Wire>()

function thawedOnce(m: Frozen<Wire>): Wire {
  let out = thaws.get(m)
  if (!out) thaws.set(m, (out = thawed<Wire>(m)))
  return out
}

function ascending(list: readonly Wire[]): boolean {
  for (let i = 1; i < list.length; i++) if ((list[i - 1]?.seq ?? 0) >= (list[i]?.seq ?? 0)) return false
  return true
}

function missingOf(shown: readonly Wire[], asks: Frozen<readonly Wire[]>): Frozen<readonly Wire[]> {
  if (!asks.length) return asks
  if (asks.length <= SCANNED) return asks.filter((m) => !shown.some((s) => s.seq === m.seq))
  const held = new Set(shown.map((m) => m.seq))
  return asks.filter((m) => !held.has(m.seq))
}

export function withReach(reach: readonly Wire[], shown: readonly Wire[], asks: Frozen<readonly Wire[]>): readonly Wire[] {
  const first = shown[0]?.seq ?? Infinity
  const older = reach.some((m) => m.seq < first) ? reach.filter((m) => m.seq < first) : []
  const missing = missingOf(shown, asks)
  if (!older.length && !missing.length) return shown
  if (!missing.length && ascending(older) && ascending(shown)) return [...older, ...shown]
  const bySeq = new Map<number, Wire>()
  for (const m of older) bySeq.set(m.seq, m)
  for (const m of missing) bySeq.set(m.seq, thawedOnce(m))
  for (const m of shown) bySeq.set(m.seq, m)
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq)
}
