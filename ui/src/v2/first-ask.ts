import { useEffect, useMemo, useSyncExternalStore } from "react"

import { haptic } from "~/kit/haptic"
import { store } from "~/live/value"
import type { Channel, Where } from "~/model"
import { useActions } from "~/nav"

export type Starting = { kind: "starting"; at: number; log?: string; on?: string } | { kind: "failed"; why: string }

export const starts = store<ReadonlyMap<string, Starting>>(new Map())
export const firstAsks = store<ReadonlyMap<string, string>>(new Map())
export const GENERAL: Where = { kind: "room", room: "general" }

export function holdFirstAsk(code: string, text: string | null): void {
  const next = new Map(firstAsks.get())
  if (text) next.set(code, text)
  else next.delete(code)
  firstAsks.set(next)
}

export function mark(code: string, s: Starting | null): void {
  const next = new Map(starts.get())
  if (s) next.set(code, s)
  else next.delete(code)
  starts.set(next)
}

export type StartCardState = "card" | "form" | "away"

const startCards = store<ReadonlyMap<string, StartCardState>>(new Map())
const awayKey = (code: string): string => `kiwi:v2:start-away:${code}`

function keptAway(code: string): boolean {
  try {
    return localStorage.getItem(awayKey(code)) !== null
  } catch {
    // Storage can be off: the card shows again each time the app opens.
    return false
  }
}

export function setStartCard(code: string, state: StartCardState): void {
  startCards.set(new Map(startCards.get()).set(code, state))
  try {
    if (state === "away") localStorage.setItem(awayKey(code), "1")
    else localStorage.removeItem(awayKey(code))
  } catch {
    // Storage can be off: the choice lasts until the app closes.
  }
}

export function useStartCard(code: string): StartCardState {
  const said = useSyncExternalStore(startCards.subscribe, startCards.get, startCards.get).get(code)
  return useMemo(() => said ?? (keptAway(code) ? "away" : "card"), [said, code])
}

export function joinedNow(code: string): { ours: boolean; ask?: string } {
  const ask = firstAsks.get().get(code)
  const ours = starts.get().has(code) || ask !== undefined
  if (starts.get().has(code)) mark(code, null)
  if (ask === undefined) return { ours }
  holdFirstAsk(code, null)
  return { ours, ask }
}

export function useFirstAsk(channel: Channel, joined: boolean): void {
  const actions = useActions()
  useEffect(() => {
    if (!joined) return
    const { ours, ask } = joinedNow(channel.code)
    if (ours) haptic("levelChange")
    if (ask) void actions.send(channel.code, GENERAL, ask)
  }, [joined, channel.code, actions])
}
