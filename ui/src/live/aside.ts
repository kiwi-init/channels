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

function ledSince(state: ChannelState, messages: readonly Wire[]): ReadonlyMap<string, number> {
  const roles = new Map<string, number>()
  const since = new Map<string, number>()
  const first = (at: Map<string, number>, name: string, seq: number) => at.set(name, Math.min(at.get(name) ?? seq, seq))
  for (const m of messages) {
    if (!m.ev || ignored(state.trust.get(m.seq)) || state.rejected.has(m.seq)) continue
    if (m.ev.op === "role.set" && isLeadRole(m.ev.role ?? undefined)) first(roles, m.ev.member, m.seq)
    if (m.ev.op === "lead.duty") first(since, m.ev.to, m.seq)
  }
  for (const [name, seq] of roles) first(since, name, seq)
  for (const m of state.members.values()) if (isLeadRole(m.persona?.role) && !roles.has(m.name)) since.set(m.name, 0)
  if (state.lead && !since.has(state.lead)) since.set(state.lead, 0)
  return since
}

export function writtenAside(state: ChannelState, messages: readonly Wire[]): AsideOf {
  const led = ledSince(state, messages)
  if (!led.size) return () => undefined
  const ruled = leadOnlyAt(state, messages)
  const known = new Map<number, string | undefined>()
  const writer = (m: Wire): string | undefined => {
    if (m.kind === "event" || m.seq > (led.get(m.from) ?? Number.POSITIVE_INFINITY) || ignored(state.trust.get(m.seq))) return undefined
    const from = state.members.get(m.from)
    if (!from || isPerson(from) || (state.placeOf.get(m.seq) ?? MAIN).kind !== "main" || shownRoomOf(state, m) !== GENERAL_ROOM) return undefined
    return ruled(m.seq) && !m.esc && !m.permission ? undefined : rootOf(m.from, state.members)
  }
  return (m) => {
    if (!known.has(m.seq)) known.set(m.seq, writer(m))
    return known.get(m.seq)
  }
}

export function apartFrom(lead: string | null, state: ChannelState, writer: AsideOf): AsideOf {
  if (!lead) return () => undefined
  const root = rootOf(lead, state.members)
  return (m) => {
    const agent = writer(m)
    return agent === root ? undefined : agent
  }
}

export const asideIn = (state: ChannelState, messages: readonly Wire[]): AsideOf => apartFrom(state.lead, state, state.lead ? writtenAside(state, messages) : () => undefined)
