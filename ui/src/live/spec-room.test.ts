import { describe, expect, test } from "bun:test"

import type { Event, Message as Wire } from "@kiwi/core/protocol.ts"
import { fold, type Roster } from "@kiwi/core/state.ts"
import { messagesOf, roomsOf } from "~/live/map"
import { whereOfRoom } from "~/live/older"
import { firstMarks, lastIn } from "~/live/seen-place"
import { whereOf } from "~/places"

const roster: Roster = [
  { name: "jow", pk: "pk-jow", owner: true, at: 0, active: true, kind: "human", display: "Jow" },
  { name: "dev", pk: "pk-dev", owner: false, at: 0, active: true, kind: "agent", runs: { harness: "claude" } },
]

const msg = (seq: number, from: string, body: string, re?: number): Wire =>
  ({ v: 1, id: `m${seq}`, seq, from, pk: `pk-${from}`, sigOk: true, kind: "msg", body, ts: seq * 1000, ...(re !== undefined ? { re: [re] } : {}) }) as Wire
const ev = (seq: number, from: string, e: Event): Wire => ({ v: 1, id: `e${seq}`, seq, from, pk: `pk-${from}`, sigOk: true, kind: "event", body: "", ev: e, ts: seq * 1000 }) as Wire
const pictures = { get: () => ({ spot: "", alt: "", state: "waiting" as const }) }

const main = { kind: "room", room: "general" } as const
const SPEC = "# Onboarding\n\n## Done when\n- [ ] it shows on the first run"

describe("a spec has no room of its own: what was said in it, old or new, is in the orchestrator's chat", () => {
  const log = [
    msg(1, "jow", "an onboarding over the AFK scene"),
    ev(2, "dev", { op: "spec.set", ask: 1, text: SPEC }),
    ev(3, "jow", { op: "spec.approve", ask: 1, v: 2 }),
    msg(4, "dev", "> it shows on the first run\n\nand after an update?", 1),
    msg(5, "jow", "only the first run", 4),
    msg(6, "dev", "on it", 1),
  ]
  const state = fold(log, roster, 0)

  test("the log still keeps the spec's room, for the apps that show it", () => {
    expect(state.rooms.get("spec:1")?.name).toBe("onboarding")
    expect(state.roomOf.get(6)).toBe("spec:1")
  })

  test("replies and old line comments show in the orchestrator's chat, and no room is listed for the spec", () => {
    const shown = messagesOf(state, log, "jow", new Map(), pictures, []).filter((m) => !m.system)
    expect(shown.map((m) => [m.seq, m.where])).toEqual([1, 4, 5, 6].map((seq) => [seq, main]))
    expect(roomsOf(state, log, "jow", {}, 0).map((r) => r.id)).toEqual(["general"])
  })

  test("they count as unread in the orchestrator's chat until it's read, and then not at all", () => {
    const unread = (seen: Record<string, number>) => roomsOf(state, log, "jow", seen, 0)[0]?.unread
    expect(unread({ main: 1 })).toBe(2)
    expect(lastIn(log, state, "jow", main)).toBe(6)
    expect(unread({ main: 6 })).toBe(0)
    expect(firstMarks(state, log, "jow")).toMatchObject({ main: 6 })
  })

  test("a link, a search hit or a remembered place in the spec's room opens the orchestrator's chat", () => {
    expect(whereOfRoom(state, "jow", "spec:1")).toEqual(main)
    expect(whereOf({ kind: "room", room: "spec:1" })).toEqual(main)
  })
})
