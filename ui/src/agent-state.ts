import { endedKey, endHolds, STOPPED } from "@kiwi/core/finished.ts"
import { unarmedAlert } from "@kiwi/core/protocol.ts"
import { commandOf, liveOf } from "~/doing"
import type { Channel, Person } from "~/model"

export type AgentState =
  | { kind: "ended"; why: string }
  | { kind: "stopped" }
  | { kind: "starting" }
  | { kind: "deaf" }
  | { kind: "unarmed"; why: string }
  | { kind: "limit"; why: string }
  | { kind: "working"; text: string; since?: number }
  | { kind: "waiting"; text: string }
  | { kind: "command"; text: string }
  | { kind: "unsure" }
  | { kind: "listening" }
  | { kind: "asleep" }
  | { kind: "off" }

const TICK_MS = 30_000

export const tickOf = (p: Pick<Person, "unarmed">): number | null => (p.unarmed ? TICK_MS : null)

export type Ends = Pick<Channel, "facts">

export function endedWhy(channel: Ends, name: string, joined?: number): string | null {
  const fact = channel.facts?.find((f) => f.key === endedKey(name))
  return fact && endHolds(fact, joined) ? fact.value : null
}

export function agentStateOf(p: Pick<Person, "presence" | "activity" | "reach" | "wakes" | "unarmed" | "deaf" | "starting">, ended: string | null, now = Date.now()): AgentState {
  if (ended === STOPPED) return { kind: "stopped" }
  if (ended !== null) return { kind: "ended", why: ended }
  if (p.deaf) return { kind: p.starting ? "starting" : "deaf" }
  if (p.presence !== "offline") {
    const unarmed = unarmedAlert(p.unarmed, now)
    if (unarmed) return { kind: "unarmed", why: unarmed }
    if (p.activity?.limit) return { kind: "limit", why: p.activity.limit }
    const live = liveOf(p)
    if (live?.busy) return { kind: "working", text: live.text, ...(live.since ? { since: live.since } : {}) }
    if (live) return { kind: "waiting", text: live.text }
    const command = commandOf(p)
    if (command) return { kind: "command", text: command }
    if (p.activity?.state === "unknown") return { kind: "unsure" }
    if (p.reach !== "wakes") return { kind: "listening" }
    return { kind: "asleep" }
  }
  return { kind: p.wakes ? "asleep" : p.starting ? "starting" : "off" }
}

export const stateIn = (channel: Ends, p: Person, now?: number): AgentState => agentStateOf(p, endedWhy(channel, p.name, p.joined), now)

export const isDown = (state: AgentState): boolean => state.kind === "ended" || state.kind === "stopped" || state.kind === "deaf" || state.kind === "off"

export const neverState = (state: never): never => {
  throw new Error(`no such agent state: ${JSON.stringify(state)}`)
}
