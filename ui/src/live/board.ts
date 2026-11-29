import { useState } from "react"

import type { ChannelState } from "@kiwi/core/state.ts"
import { same } from "@kiwi/core/state/same.ts"
import { shownSame } from "~/words"

export const PER_MESSAGE: ReadonlySet<string> = new Set(["head", "members", "trust", "threadOf", "threadPeople", "roomOf", "placeOf", "places", "askHeads", "rejected", "chatBy"])

export const SEAT_COUNTERS: ReadonlySet<string> = new Set(["lastSeen", "messages"])

type Fields = Readonly<Record<string, unknown>>

function sameSeat(a: Fields, b: Fields): boolean {
  for (const k in a) if (!SEAT_COUNTERS.has(k) && !(Object.hasOwn(b, k) && same(a[k], b[k]))) return false
  for (const k in b) if (!SEAT_COUNTERS.has(k) && !Object.hasOwn(a, k)) return false
  return true
}

function sameSeats(a: ChannelState["members"], b: ChannelState["members"]): boolean {
  if (a.size !== b.size) return false
  const others = b.values()
  for (const seat of a.values()) {
    const other = others.next().value
    if (!other || !sameSeat(seat, other)) return false
  }
  return true
}

function sameBoard(was: ChannelState, now: ChannelState): boolean {
  const a: Fields = was
  const b: Fields = now
  for (const k in b) if (!PER_MESSAGE.has(k) && !(Object.hasOwn(a, k) && Object.is(a[k], b[k]))) return false
  for (const k in a) if (!Object.hasOwn(b, k)) return false
  if (!sameSeats(was.members, now.members)) return false
  for (const m of now.openAsks) if (!same(was.placeOf.get(m.seq), now.placeOf.get(m.seq))) return false
  for (const t of now.tasks.values()) {
    if (t.ask === undefined) continue
    if (was.askHeads.has(t.ask) !== now.askHeads.has(t.ask) || !same(was.askHeads.get(t.ask), now.askHeads.get(t.ask))) return false
  }
  return true
}

interface KeptBoard {
  state: ChannelState
}

export function keptBoard(was: KeptBoard | null, state: ChannelState): KeptBoard {
  if (was?.state === state) return was
  return was && sameBoard(was.state, state) ? was : { state }
}

export function useBoard(state: ChannelState): ChannelState {
  const [kept, setKept] = useState(() => keptBoard(null, state))
  const next = keptBoard(kept, state)
  if (next !== kept) setKept(next)
  return next.state
}

export function useStable<T>(value: T): T {
  const [kept, setKept] = useState(() => ({ value }))
  if (shownSame(kept.value, value)) return kept.value
  setKept({ value })
  return value
}
