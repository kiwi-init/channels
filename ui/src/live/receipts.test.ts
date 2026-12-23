import { describe, expect, test } from "bun:test"

import type { Message as Wire } from "@kiwi/core/protocol.ts"
import { fold, type ChannelState, type Roster } from "@kiwi/core/state.ts"
import { addMarks } from "@kiwi/core/receipts.ts"
import type { AgentState } from "~/agent-state"
import { reachedOf, receiptsOf, withReceipts } from "~/live/receipts"
import type { Message } from "~/model"

const roster: Roster = [
  { name: "jow", pk: "pk-jow", owner: true, at: 0, active: true, kind: "human", display: "Jow" },
  { name: "win", pk: "pk-win", owner: false, at: 0, active: true, kind: "agent", runs: { harness: "claude" } },
  { name: "dev", pk: "pk-dev", owner: false, at: 0, active: true, kind: "agent", runs: { harness: "claude" } },
  { name: "atlas", pk: "pk-atlas", owner: false, at: 0, active: true, kind: "agent", runs: { harness: "claude" } },
]

let next = 10
const wire = (over: Partial<Wire>): Wire => {
  next++
  return { v: 1, id: `w${next}`, seq: next, from: "win", pk: `pk-${over.from ?? "win"}`, sigOk: true, kind: "msg", body: "hi", ts: next * 1000, rts: next * 1000, ...over } as Wire
}
const pkOf = (n: string) => `pk-${n}`
const here = new Map([
  ["win", {}],
  ["dev", {}],
  ["atlas", {}],
])
const led = (log: Wire[], doing: [number, string][] = []): ChannelState =>
  ({ ...fold(log, roster, 0), lead: "atlas", tasks: new Map(doing.map(([id, owner]) => [id, { id, owner, state: "doing" }])) }) as unknown as ChannelState
const deaf =
  (...names: string[]) =>
  (name: string): AgentState | undefined =>
    names.includes(name) ? { kind: "deaf" } : undefined
const under = (log: Wire[], state: ChannelState, marks: Parameters<typeof receiptsOf>[3], busy: Record<string, string>, reached: ReturnType<typeof reachedOf>) => [
  ...receiptsOf(state, log, "jow", marks, pkOf, String, (n) => (busy[n] ? { text: busy[n] } : null), 0, reached),
]

describe("the line under a person's message says who is not there (T614)", () => {
  test("an agent nothing can wake is named at once, in place of Delivered", () => {
    const m = wire({ from: "jow", to: ["win"], body: "any news?" })
    const marks = addMarks(new Map(), [{ pk: "pk-win", seq: 1, at: 1 }])
    expect(under([m], led([m]), marks, {}, reachedOf(new Map(), deaf("win"), false))).toEqual([[m.seq, { sign: { gone: "win can't be woken" } }]])
  })

  test("an agent nothing answers for is named only once everyone had time to answer", () => {
    const m = wire({ from: "jow", to: ["win"], body: "any news?" })
    const marks = addMarks(new Map(), [{ pk: "pk-win", seq: 1, at: 1 }])
    expect(under([m], led([m]), marks, {}, reachedOf(new Map(), deaf(), false))).toEqual([[m.seq, { receipt: "Delivered" }]])
    expect(under([m], led([m]), marks, {}, reachedOf(new Map(), deaf(), true))).toEqual([[m.seq, { sign: { gone: "win isn't listening" } }]])
  })

  test("one your message wakes isn't named, offline or not", () => {
    const m = wire({ from: "jow", to: ["win"], body: "any news?" })
    const marks = addMarks(new Map(), [{ pk: "pk-win", seq: 1, at: 1 }])
    expect(
      under(
        [m],
        led([m]),
        marks,
        {},
        reachedOf(new Map(), () => ({ kind: "asleep" }), true)
      )
    ).toEqual([[m.seq, { receipt: "Delivered" }]])
  })

  test("several are named together, and whoever read it still shows", () => {
    const m = wire({ from: "jow", to: ["win", "dev", "atlas"], body: "any news?" })
    const marks = addMarks(new Map(), [{ pk: "pk-atlas", seq: m.seq, at: 1 }])
    expect(under([m], led([m]), marks, {}, reachedOf(new Map([["atlas", {}]]), deaf(), true))).toEqual([[m.seq, { receipt: "Read by atlas", sign: { gone: "win, dev aren't listening" } }]])
  })

  test("it goes once the agent reads the message", () => {
    const m = wire({ from: "jow", to: ["win"], body: "any news?" })
    const marks = addMarks(new Map(), [{ pk: "pk-win", seq: m.seq, at: 7 }])
    expect(under([m], led([m]), marks, {}, reachedOf(new Map(), deaf("win"), true))).toEqual([[m.seq, { receipt: "Read 7" }]])
  })
})

describe("an agent that is gone on purpose is not in the line under a message", () => {
  const states = (ended: string[], unreachable: string[]) => (name: string) =>
    ended.includes(name) ? { kind: "ended" as const, why: "T3 is done" } : unreachable.includes(name) ? { kind: "deaf" as const } : undefined

  test("one that ended is not named, to everyone or by name, while one still here that nothing can wake is", () => {
    const all = wire({ from: "jow", body: "anyone?" })
    const named = wire({ from: "jow", to: ["win"], body: "win?" })
    const off = reachedOf(new Map(), states(["win", "atlas"], ["dev"]), true)
    const marks = addMarks(new Map(), [{ pk: "pk-win", seq: 1, at: 1 }])
    expect(under([all], led([all]), marks, {}, off)).toEqual([[all.seq, { sign: { gone: "dev can't be woken" } }]])
    expect(under([named], led([named]), marks, {}, off)).toEqual([])
  })

  test("what it read before it ended still says so, and it doesn't hold back Read by everyone", () => {
    const m = wire({ from: "jow", body: "anyone?" })
    const off = reachedOf(
      new Map([
        ["dev", {}],
        ["atlas", {}],
      ]),
      states(["win"], []),
      true
    )
    const read = (...names: string[]) =>
      addMarks(
        new Map(),
        ["win", "dev", "atlas"].map((n) => ({ pk: `pk-${n}`, seq: names.includes(n) ? m.seq : 1, at: 1 }))
      )
    expect(under([m], led([m]), read("win"), {}, off)).toEqual([[m.seq, { receipt: "Read by win" }]])
    expect(under([m], led([m]), read("dev", "atlas"), {}, off)).toEqual([[m.seq, { receipt: "Read by everyone 1" }]])
  })

  test("a stopped lead is still named, says how to get an answer, and holds back Read by everyone", () => {
    const m = wire({ from: "jow", body: "anyone?" })
    const state = led([m])
    if (!state.lead) throw new Error("no lead")
    const here = new Map(["win", "dev", "atlas"].filter((n) => n !== state.lead).map((n) => [n, {}]))
    const stopped = (name: string) => (name === state.lead ? { kind: "stopped" as const } : undefined)
    const read = addMarks(
      new Map(),
      ["win", "dev", "atlas"].map((n) => ({ pk: `pk-${n}`, seq: n === state.lead ? 1 : m.seq, at: 1 }))
    )
    const said = under([m], state, read, {}, reachedOf(here, stopped, true, state.lead))
    expect(said).toHaveLength(1)
    expect(said[0]![1]).toMatchObject({ sign: { gone: "The lead was stopped; start it to get an answer" } })
    expect(JSON.stringify(said)).not.toContain("everyone")
  })

  test("one that was removed or left is not named", () => {
    const m = wire({ from: "jow", to: ["win", "dev"], body: "any news?" })
    const without = fold(
      [m],
      roster.map((r) => (r.name === "win" ? { ...r, active: false } : r)),
      0
    )
    expect(under([m], without, new Map(), {}, reachedOf(new Map(), deaf("win", "dev"), true))).toEqual([[m.seq, { sign: { gone: "dev can't be woken" } }]])
  })
})

describe("a message in a room counts only the agents the room reaches (T1000)", () => {
  const made = wire({ from: "jow", kind: "event", body: "", ev: { op: "room.create", id: "side0001", name: "side" } })
  const posted = wire({ from: "win", room: "side0001", body: "I read this room" })
  const off = reachedOf(new Map(), deaf("win", "dev", "atlas"), true)

  test("an agent that posted there is named, one that never did is not", () => {
    const m = wire({ from: "jow", room: "side0001", body: "anyone in this room?" })
    const log = [made, posted, m]
    expect(under(log, fold(log, roster, 0), new Map(), {}, off)).toEqual([[m.seq, { sign: { gone: "win can't be woken" } }]])
  })

  test("a mention names one that never posted there, and the lead hears a person", () => {
    const m = wire({ from: "jow", room: "side0001", body: "@dev you too" })
    const log = [made, posted, m]
    expect(under(log, fold(log, roster, 0), new Map(), {}, off)).toEqual([[m.seq, { sign: { gone: "win, dev can't be woken" } }]])
    expect(under(log, led(log), new Map(), {}, off)).toEqual([[m.seq, { sign: { gone: "win, atlas, dev can't be woken" } }]])
  })

  test("#general still counts every agent", () => {
    const m = wire({ from: "jow", body: "anyone?" })
    const log = [made, posted, m]
    expect(under(log, fold(log, roster, 0), new Map(), {}, off)).toEqual([[m.seq, { sign: { gone: "win, dev, atlas can't be woken" } }]])
  })
})

describe("the line under a person's message says who is busy, and how far back the message is (T614)", () => {
  test("its task, the messages that reach it first, and the lead to ask", () => {
    const before = [wire({ from: "jow", to: ["win"], body: "one" }), wire({ from: "atlas", to: ["win"], body: "two" })]
    const m = wire({ from: "jow", to: ["win"], body: "is the bubble in my app?" })
    const log = [...before, m]
    const marks = addMarks(new Map(), [{ pk: "pk-win", seq: 1, at: 1 }])
    const said = under(log, led(log, [[31, "win"]]), marks, { win: "running Bash" }, reachedOf(here, deaf(), true))
    expect(said).toEqual([[m.seq, { receipt: "win is busy on T31 · 2 messages ahead of yours", sign: { ask: { to: "atlas", name: "atlas", about: "win" } } }]])
  })

  test("with no task it says what the agent is doing, and one message ahead is singular", () => {
    const before = wire({ from: "atlas", to: ["win"], body: "one" })
    const m = wire({ from: "jow", to: ["win"], body: "and this?" })
    const marks = addMarks(new Map(), [{ pk: "pk-win", seq: 1, at: 1 }])
    const said = under([before, m], led([before, m]), marks, { win: "thinking" }, reachedOf(here, deaf(), true))
    expect(said[0]?.[1].receipt).toBe("win is busy · thinking · 1 message ahead of yours")
  })

  test("yours is next when nothing else waits for it", () => {
    const m = wire({ from: "jow", to: ["win"], body: "and this?" })
    const marks = addMarks(new Map(), [{ pk: "pk-win", seq: m.seq - 1, at: 1 }])
    expect(under([m], led([m]), marks, { win: "thinking" }, reachedOf(here, deaf(), true))[0]?.[1].receipt).toBe("win is busy · thinking · yours is next")
  })

  test("the row carries the sign beside the receipt", () => {
    const m = wire({ from: "jow", to: ["win"], body: "and this?" })
    const row = { seq: m.seq } as Message
    const marks = addMarks(new Map(), [{ pk: "pk-win", seq: m.seq - 1, at: 1 }])
    const shown = withReceipts(
      [row],
      receiptsOf(led([m]), [m], "jow", marks, pkOf, String, () => ({ text: "thinking" }), 0, reachedOf(here, deaf(), true))
    )
    expect(shown[0]).toEqual({ seq: m.seq, receipt: "win is busy · thinking · yours is next", sign: { ask: { to: "atlas", name: "atlas", about: "win" } } })
  })
})
