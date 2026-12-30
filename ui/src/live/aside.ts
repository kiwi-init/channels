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

type LeadChange = { seq: number; who: string } & ({ by: "role" | "gone"; leads: boolean } | { by: "persona"; leads: boolean; led: boolean } | { by: "duty"; from: number })
type Duty = Extract<LeadChange, { by: "duty" }>

function leadChange(m: Wire): LeadChange | undefined {
  const ev = m.ev
  if (ev?.op === "role.set") return { seq: m.seq, who: ev.member, by: "role", leads: isLeadRole(ev.role ?? undefined) }
  if (ev?.op === "scope.set" && !ev.keepLead) return { seq: m.seq, who: ev.member, by: "persona", leads: !!ev.lead, led: !!ev.wasLead }
  if (ev?.op === "member.gone") return { seq: m.seq, who: ev.member, by: "gone", leads: false }
  return ev?.op === "lead.duty" ? { seq: m.seq, who: ev.to, by: "duty", from: ev.from } : undefined
}

function ledFromStart(first: LeadChange | undefined, now: { leads: boolean; active: boolean }): boolean {
  if (first?.by === "persona") return first.led
  return now.leads && (!first || (first.by === "gone" && !now.active))
}

function leadersAt(state: ChannelState, messages: readonly Wire[]): ((seq: number) => ReadonlySet<string>) | undefined {
  const changes = messages.flatMap((m) => {
    const change = ignored(state.trust.get(m.seq)) ? undefined : leadChange(m)
    const left = change?.by === "duty" && !state.members.get(change.who)?.active
    return change && (left || !state.rejected.has(m.seq)) ? [change] : []
  })
  const members = [...state.members.values()].map((m) => ({ name: m.name, active: m.active, leads: isLeadRole(m.persona?.role) }))
  if (!state.lead && !members.some((m) => m.leads) && !changes.some((c) => c.by === "duty" || c.leads || (c.by === "persona" && c.led))) return undefined
  const duties = changes.filter((c) => c.by === "duty")
  const proven = (duty: Duty) => (duties[duties.indexOf(duty) + 1]?.from ?? state.duty?.since) === duty.seq
  const first = (name: string) => changes.find((c) => c.by !== "duty" && c.who === name)
  const personas = new Set(members.flatMap((m) => (ledFromStart(first(m.name), m) ? [m.name] : [])))
  let role: string | undefined
  let duty: Duty | undefined
  const turns: { seq: number; who: ReadonlySet<string> }[] = [{ seq: 0, who: new Set(personas) }]
  for (const c of changes) {
    if (c.by === "duty") duty = c
    else {
      if (c.by === "gone" && duty?.who === c.who) duty = undefined
      if (c.by !== "role") personas.delete(c.who)
      if (role === c.who) role = undefined
      if (c.leads && c.by === "role") role = c.who
      else if (c.leads) personas.add(c.who)
    }
    const home = personas.size || role === undefined ? personas : [role]
    turns.push({ seq: c.seq, who: new Set(!duty ? home : proven(duty) ? [duty.who] : []) })
  }
  return (seq) => turns.findLast((turn) => turn.seq < seq)?.who ?? new Set()
}

export function writtenAside(state: ChannelState, messages: readonly Wire[]): AsideOf {
  const leaders = leadersAt(state, messages)
  if (!leaders) return () => undefined
  const ruled = leadOnlyAt(state, messages)
  const known = new Map<number, string | undefined>()
  const writer = (m: Wire): string | undefined => {
    if (m.kind === "event" || leaders(m.seq).has(m.from) || ignored(state.trust.get(m.seq))) return undefined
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
