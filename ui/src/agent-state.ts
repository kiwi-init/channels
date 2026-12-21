import { endedKey, endedNow } from "@kiwi/core/finished.ts"
import { unarmedAlert } from "@kiwi/core/protocol.ts"
import { liveOf } from "~/doing"
import type { Channel, Person } from "~/model"

export type AgentState =
  | { kind: "ended"; why: string }
  | { kind: "starting" }
  | { kind: "deaf" }
  | { kind: "unarmed"; why: string }
  | { kind: "limit"; why: string }
  | { kind: "working"; text: string; since?: number }
  | { kind: "waiting"; text: string }
  | { kind: "unsure" }
  | { kind: "listening" }
  | { kind: "asleep" }
  | { kind: "off" }

const TICK_MS = 30_000
const STARTING_MS = 60_000

export const tickOf = (p: Pick<Person, "presence" | "unarmed">): number | null => (p.unarmed || p.presence === "offline" ? TICK_MS : null)

type Ends = Pick<Channel, "facts" | "turns">

export function endedWhy(channel: Ends, name: string): string | null {
  const fact = channel.facts?.find((f) => f.key === endedKey(name))
  const last = channel.turns?.filter((turn) => turn.seat === name).at(-1)?.at
  return fact && endedNow(fact, last) ? fact.value : null
}

export function agentStateOf(p: Pick<Person, "presence" | "activity" | "reach" | "wakes" | "unarmed" | "deaf" | "joined">, ended: string | null, now = Date.now()): AgentState {
  if (ended !== null) return { kind: "ended", why: ended }
  const starting = now - p.joined < STARTING_MS
  if (p.deaf) return { kind: starting ? "starting" : "deaf" }
  if (p.presence !== "offline") {
    const unarmed = unarmedAlert(p.unarmed, now)
    if (unarmed) return { kind: "unarmed", why: unarmed }
    if (p.activity?.limit) return { kind: "limit", why: p.activity.limit }
    const live = liveOf(p)
    if (live?.busy) return { kind: "working", text: live.text, ...(live.since ? { since: live.since } : {}) }
    if (live) return { kind: "waiting", text: live.text }
    if (p.activity?.state === "unknown") return { kind: "unsure" }
    if (p.reach !== "wakes") return { kind: "listening" }
    return { kind: "asleep" }
  }
  return { kind: p.wakes ? "asleep" : starting ? "starting" : "off" }
}

export const stateIn = (channel: Ends, p: Person, now?: number): AgentState => agentStateOf(p, endedWhy(channel, p.name), now)

export const isDown = (state: AgentState): boolean => state.kind === "ended" || state.kind === "deaf" || state.kind === "off"

export const neverState = (state: never): never => {
  throw new Error(`no such agent state: ${JSON.stringify(state)}`)
}
