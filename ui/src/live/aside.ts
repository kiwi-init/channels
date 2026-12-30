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

type LeadChange = { seq: number; who: string } & ({ by: "role"; leads: boolean } | { by: "persona"; leads: boolean; led: boolean } | { by: "duty" })

function leadChange(m: Wire): LeadChange | undefined {
  const ev = m.ev
  if (ev?.op === "role.set") return { seq: m.seq, who: ev.member, by: "role", leads: isLeadRole(ev.role ?? undefined) }
  if (ev?.op === "scope.set" && ev.lead !== undefined) return { seq: m.seq, who: ev.member, by: "persona", leads: ev.lead, led: !!ev.wasLead }
  return ev?.op === "lead.duty" ? { seq: m.seq, who: ev.to, by: "duty" } : undefined
}

function leadersAt(state: ChannelState, messages: readonly Wire[]): ((seq: number) => ReadonlySet<string>) | undefined {
  const changes = messages.flatMap((m) => {
    const change = ignored(state.trust.get(m.seq)) || state.rejected.has(m.seq) ? undefined : leadChange(m)
    return change ? [change] : []
  })
  const given = new Set(changes.flatMap((c) => (c.by === "role" && c.leads ? [c.who] : [])))
  const personas = new Set<string>()
  for (const m of state.members.values()) {
    const change = changes.find((c) => c.by === "persona" && c.who === m.name)
    if (change?.by === "persona" ? change.led : isLeadRole(m.persona?.role) && !given.has(m.name)) personas.add(m.name)
  }
  let role = state.lead && !changes.some((c) => c.who === state.lead) ? state.lead : undefined
  let duty: LeadChange | undefined
  const home = () => (personas.size ? personas : role === undefined ? [] : [role])
  const lastDuty = changes.findLast((c) => c.by === "duty")?.seq
  const turns = [{ seq: 0, who: new Set(home()) }]
  for (const c of changes) {
    if (c.by === "duty") duty = c
    else if (c.by === "persona") personas[c.leads ? "add" : "delete"](c.who)
    else if (c.leads) role = c.who
    else if (role === c.who) role = undefined
    const dutyOver = duty?.seq === lastDuty && state.duty?.since !== lastDuty
    turns.push({ seq: c.seq, who: new Set([...(duty ? [duty.who] : []), ...(!duty || dutyOver ? home() : [])]) })
  }
  if (state.lead) turns.at(-1)?.who.add(state.lead)
  if (turns.every((turn) => !turn.who.size)) return undefined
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
