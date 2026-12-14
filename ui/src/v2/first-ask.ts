import { useEffect } from "react"

import { haptic } from "~/kit/haptic"
import { store } from "~/live/value"
import type { Channel, Where } from "~/model"
import { useActions } from "~/nav"

export type Starting = { kind: "starting"; at: number; log?: string } | { kind: "failed"; why: string }

export const starts = store<ReadonlyMap<string, Starting>>(new Map())
export const firstAsks = store<ReadonlyMap<string, string>>(new Map())
const GENERAL: Where = { kind: "room", room: "general" }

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
