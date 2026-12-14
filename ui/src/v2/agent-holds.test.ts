import { describe, expect, test } from "bun:test"
import { makeHolds, stillStarting, type Clock, type Held } from "./agent-holds.ts"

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
  const sent: string[] = []
  const shown: string[][] = []
  const holds = makeHolds(5000, (held) => shown.push([...held.keys()]), clock)
  const commit = (name: string, held: Held) => void sent.push(`${held.kind === "stop" ? "stop" : `switch ${held.to}`} ${name}`)
  return { clock, sent, shown, holds, commit }
}

describe("a Stop or Switch waits in the row with Undo before it's sent", () => {
  test("nothing is sent until the hold runs out, then it's sent once and the row lets go", () => {
    const { clock, sent, shown, holds, commit } = setup()
    holds.hold("nova", { kind: "stop" }, commit)
    expect(sent).toEqual([])
    expect(shown.at(-1)).toEqual(["nova"])
    clock.run()
    expect(sent).toEqual(["stop nova"])
    expect(shown.at(-1)).toEqual([])
    clock.run()
    expect(sent).toEqual(["stop nova"])
  })

  test("Undo drops it: nothing is sent, and a second Undo says there was nothing left to undo", () => {
    const { clock, sent, holds, commit } = setup()
    holds.hold("nova", { kind: "stop" }, commit)
    expect(holds.undo("nova")).toBe(true)
    expect(holds.undo("nova")).toBe(false)
    clock.run()
    expect(sent).toEqual([])
  })

  test("a new choice on the same row replaces the one waiting, with one timer", () => {
    const { clock, sent, holds, commit } = setup()
    holds.hold("sumi", { kind: "switch", to: "claude" }, commit)
    holds.hold("sumi", { kind: "switch", to: "codex" }, commit)
    expect(clock.pending()).toBe(1)
    clock.run()
    expect(sent).toEqual(["switch codex sumi"])
  })

  test("leaving the list sends what was waiting at once, so a choice is never lost", () => {
    const { clock, sent, shown, holds, commit } = setup()
    holds.hold("nova", { kind: "stop" }, commit)
    holds.hold("sumi", { kind: "switch", to: "claude" }, commit)
    holds.flush()
    expect(sent).toEqual(["stop nova", "switch claude sumi"])
    expect(shown.at(-1)).toEqual([])
    expect(clock.pending()).toBe(0)
  })
})

describe("an agent started from a chip shows as Starting until it joins", () => {
  test("a row whose agent is in the list goes; the ones still on their way stay", () => {
    const starting = [
      { id: 1, role: "coder", harness: "claude" as const, handle: "quill" },
      { id: 2, role: "coder", harness: "claude" as const },
      { id: 3, role: "tester", harness: "codex" as const, handle: "otto" },
    ]
    expect(stillStarting(starting, new Set(["quill", "atlas"])).map((s) => s.id)).toEqual([2, 3])
  })
})
