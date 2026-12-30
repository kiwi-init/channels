import { GENERAL_ROOM, ignored, type Message as Wire } from "@kiwi/core/protocol.ts"
import { rootOf } from "@kiwi/core/room-rules.ts"
import { isLeadRole, isPerson, MAIN, type ChannelState } from "@kiwi/core/state.ts"
import { shownRoomOf } from "~/live/spec-room"
import { v2Wanted } from "~/v2/flag"

export type AsideOf = (m: Wire) => string | undefined

export const keepsApart = (): boolean => typeof location !== "undefined" && v2Wanted()

function leadOnlyAt(state: ChannelState, messages: readonly Wire[]): (seq: number) => boolean {
  const turns = messages.flatMap((m) => (m.ev?.op === "main.lead.set" && !ignored(state.trust.get(m.seq)) && !state.rejected.has(m.seq) ? [{ seq: m.seq, on: m.ev.on }] : []))
  const before = turns[0] ? !turns[0].on : state.mainLeadOnly
  return (seq) => turns.findLast((turn) => turn.seq < seq)?.on ?? before
}

function ledIn(state: ChannelState, messages: readonly Wire[]): ReadonlySet<string> {
  const led = new Set(state.lead ? [state.lead] : [])
  for (const m of state.members.values()) if (isLeadRole(m.persona?.role)) led.add(m.name)
  for (const m of messages) {
    if (!m.ev || ignored(state.trust.get(m.seq)) || state.rejected.has(m.seq)) continue
    if (m.ev.op === "role.set" && isLeadRole(m.ev.role ?? undefined)) led.add(m.ev.member)
    if (m.ev.op === "lead.duty") led.add(m.ev.to)
  }
  return led
}

export function writtenAside(state: ChannelState, messages: readonly Wire[]): AsideOf {
  const led = ledIn(state, messages)
  if (!led.size) return () => undefined
  const ruled = leadOnlyAt(state, messages)
  const known = new Map<number, string | undefined>()
  const writer = (m: Wire): string | undefined => {
    if (m.kind === "event" || led.has(m.from) || ignored(state.trust.get(m.seq))) return undefined
    const from = state.members.get(m.from)
    if (!from || isPerson(from) || (state.placeOf.get(m.seq) ?? MAIN).kind !== "main" || shownRoomOf(state, m) !== GENERAL_ROOM) return undefined
    return ruled(m.seq) && !m.esc && !m.permission ? undefined : rootOf(m.from, state.members)
  }
  return (m) => {
    if (!known.has(m.seq)) known.set(m.seq, writer(m))
    return known.get(m.seq)
  }
}

export const asideIn = (state: ChannelState, messages: readonly Wire[]): AsideOf => (state.lead ? writtenAside(state, messages) : () => undefined)
