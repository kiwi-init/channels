import { describe, expect, test } from "bun:test"
import type { Clock } from "./agent-holds.ts"
import { customRoles, loadIn, makeUndo, moved, nextFor, slotAt, stillOurs, type Undoable } from "./route-undo.ts"

function fakeClock(): Clock & { run: () => void; pending: () => number } {
  const timers = new Map<number, () => void>()
  let next = 0
  return {
    set: (run) => (timers.set(++next, run), next),
    clear: (timer) => void timers.delete(timer as number),
    run: () => {
      const due = [...timers.values()]
      timers.clear()
      for (const fire of due) fire()
    },
    pending: () => timers.size,
  }
}

function setup() {
  const clock = fakeClock()
  const shown: (Undoable | null)[] = []
  const undo = makeUndo(5000, (entry) => shown.push(entry), clock)
  return { clock, shown, undo }
}

describe("every routing change can be taken back for a few seconds", () => {
  test("a change shows its label and Undo returns what was there before", () => {
    const { shown, undo } = setup()
    undo.note("route.coder", "cobalt", "Coder · cobalt, flint")
    expect(shown.at(-1)?.label).toBe("Coder · cobalt, flint")
    expect(undo.undo()).toEqual({ key: "route.coder", was: "cobalt", label: "Coder · cobalt, flint" })
    expect(shown.at(-1)).toBeNull()
    expect(undo.undo()).toBeNull()
  })

  test("a burst on one role undoes as one, back to before the first change", () => {
    const { clock, undo } = setup()
    undo.note("route.coder", null, "Coder · cobalt")
    undo.note("route.coder", "cobalt", "Coder · cobalt, flint")
    undo.note("route.coder", "cobalt flint", "Coder · cobalt, flint, sumi")
    expect(clock.pending()).toBe(1)
    expect(undo.undo()).toEqual({ key: "route.coder", was: null, label: "Coder · cobalt, flint, sumi" })
  })

  test("a change on another role starts its own Undo", () => {
    const { undo } = setup()
    undo.note("route.coder", "cobalt", "Coder · flint")
    undo.note("role.tester", "codex", "Tester · Claude Code")
    expect(undo.undo()).toEqual({ key: "role.tester", was: "codex", label: "Tester · Claude Code" })
  })

  test("the strip goes away on its own once the time runs out", () => {
    const { clock, shown, undo } = setup()
    undo.note("route.coder", "cobalt", "Coder · flint")
    clock.run()
    expect(shown.at(-1)).toBeNull()
    expect(undo.undo()).toBeNull()
  })

  test("dropping it closes the strip without taking anything back", () => {
    const { clock, shown, undo } = setup()
    undo.note("route.coder", "cobalt", "Coder · flint")
    undo.drop()
    expect(shown.at(-1)).toBeNull()
    expect(clock.pending()).toBe(0)
    expect(undo.undo()).toBeNull()
  })
})

describe("Undo leaves alone what somebody else changed since", () => {
  const entry: Undoable = { key: "role.counts", was: null, put: "claude", label: "Counts", also: [{ key: "brief.counts", was: null, put: "counts beans" }] }
  const back = (now: Record<string, string>) => stillOurs(entry, (key) => now[key] ?? null).map((b) => b.key)

  test("only what is still as it was put goes back, not what was removed; without a note of that, all of it", () => {
    expect(back({ "role.counts": "claude", "brief.counts": "counts beans" })).toEqual(["role.counts", "brief.counts"])
    expect(back({ "role.counts": "codex", "brief.counts": "counts beans" })).toEqual(["brief.counts"])
    expect(back({ "role.counts": "claude" })).toEqual(["role.counts"])
    expect(back({})).toEqual([])
    expect(stillOurs(entry, () => undefined)).toEqual([])
    expect(stillOurs({ key: "areas.counts", was: "src/beans", put: null, label: "Counts" }, () => null)).toHaveLength(1)
    expect(stillOurs({ key: "route.coder", was: "cobalt", label: "Coder" }, () => "flint")).toHaveLength(1)
  })
})

describe("dragging a row moves it in the order", () => {
  test("moves a row up or down and keeps everyone else in order", () => {
    expect(moved(["cobalt", "flint", "sumi"], 2, 0)).toEqual(["sumi", "cobalt", "flint"])
    expect(moved(["cobalt", "flint", "sumi"], 0, 2)).toEqual(["flint", "sumi", "cobalt"])
    expect(moved(["cobalt", "flint", "sumi"], 1, 1)).toEqual(["cobalt", "flint", "sumi"])
  })

  test("a drop past either end lands at that end, and a bad start changes nothing", () => {
    expect(moved(["cobalt", "flint", "sumi"], 0, 9)).toEqual(["flint", "sumi", "cobalt"])
    expect(moved(["cobalt", "flint", "sumi"], 2, -3)).toEqual(["sumi", "cobalt", "flint"])
    expect(moved(["cobalt", "flint"], 5, 0)).toEqual(["cobalt", "flint"])
  })

  test("the slot under the pointer is how many row middles it has passed", () => {
    const mids = [20, 60, 100]
    expect(slotAt(0, mids)).toBe(0)
    expect(slotAt(40, mids)).toBe(1)
    expect(slotAt(80, mids)).toBe(2)
    expect(slotAt(140, mids)).toBe(3)
  })
})

describe("the role says who takes its next task", () => {
  const agents = [
    { name: "cobalt", free: false },
    { name: "flint", free: true },
    { name: "sumi", free: true },
  ]

  test("the first free agent in the order takes it", () => {
    expect(nextFor(["cobalt", "flint", "sumi"], agents, null, "claude")).toEqual({ kind: "agent", name: "flint" })
    expect(nextFor(["sumi", "flint"], agents, null, "claude")).toEqual({ kind: "agent", name: "sumi" })
  })

  test("with nobody free it starts the model tried first", () => {
    const pref = { harness: "claude" as const, priority: 3, more: [{ harness: "codex" as const, priority: 1 }] }
    expect(nextFor(["cobalt"], agents, pref, "claude")).toEqual({ kind: "spawn", model: { harness: "codex" } })
  })

  test("with no model set it starts the channel's default harness", () => {
    expect(nextFor([], agents, null, "codex")).toEqual({ kind: "spawn", model: { harness: "codex" } })
  })
})

describe("custom roles and caps on the routing board", () => {
  test("roles beyond the built-in six come from role. and route. facts, once each, sorted", () => {
    expect(customRoles(["role.default", "role.security", "route.docs", "route.security", "role.Bad", "notes"])).toEqual(["docs", "security"])
  })

  test("the next task skips a model at its cap, and says so when every model is full", () => {
    const channel = {
      lead: "atlas",
      people: [
        { name: "atlas", kind: "agent", harness: "claude", model: "opus" },
        { name: "a", kind: "agent", harness: "claude", model: "opus" },
      ],
    }
    const load = loadIn(channel)
    expect(load({ harness: "claude", model: "opus" })).toBe(1)
    const pref = { harness: "claude" as const, model: "opus", max: 1, more: [{ harness: "codex" as const, model: "gpt-6", priority: 2 }] }
    expect(nextFor([], [], pref, "claude", load)).toEqual({ kind: "spawn", model: { harness: "codex", model: "gpt-6", priority: 2 } })
    expect(nextFor([], [], { harness: "claude", model: "opus", max: 1 }, "claude", load)).toEqual({ kind: "full" })
  })
})
