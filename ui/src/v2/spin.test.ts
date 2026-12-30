import { afterAll, afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test"

import { registerSpinner } from "~/v2/spin"

const SWAPPED = ["document", "setInterval", "clearInterval", "matchMedia"] as const
const saved = new Map(SWAPPED.map((name) => [name, Reflect.get(globalThis, name)]))

let hidden = false
let reduced = false
let intervals: { id: number; every: number; tick: () => void; cleared: boolean }[] = []
let listeners: (() => void)[] = []

const fakeEl = (): HTMLElement => ({ style: { transform: "" } }) as unknown as HTMLElement

beforeEach(() => {
  hidden = false
  reduced = false
  intervals = []
  listeners = []
  setSystemTime(new Date(1_000_000))
  Reflect.set(globalThis, "document", {
    get hidden() {
      return hidden
    },
    documentElement: {
      get dataset() {
        return reduced ? { motion: "reduced" } : {}
      },
    },
    addEventListener: (_: string, listener: () => void) => void listeners.push(listener),
    removeEventListener: (_: string, listener: () => void) => void (listeners = listeners.filter((l) => l !== listener)),
  })
  Reflect.set(globalThis, "matchMedia", () => ({ matches: false }))
  Reflect.set(globalThis, "setInterval", (tick: () => void, every: number) => {
    const id = intervals.length + 1
    intervals.push({ id, every, tick, cleared: false })
    return id
  })
  Reflect.set(globalThis, "clearInterval", (id: number) => {
    const found = intervals.find((x) => x.id === id)
    if (found) found.cleared = true
  })
})

afterEach(() => void setSystemTime())

afterAll(() => {
  for (const [name, value] of saved) Reflect.set(globalThis, name, value)
})

describe("shared phase-locked spinner", () => {
  test("multiple spinners share one timer, step in lockstep, and stop when unmounted", () => {
    const a = fakeEl()
    const b = fakeEl()
    const offA = registerSpinner(a)
    const offB = registerSpinner(b)
    expect(intervals.filter((x) => !x.cleared).length).toBe(1)
    expect(a.style.transform).toBe(b.style.transform)
    const first = a.style.transform
    intervals[0]!.tick()
    expect(a.style.transform).not.toBe(first)
    expect(a.style.transform).toBe(b.style.transform)
    offA()
    expect(intervals.filter((x) => !x.cleared).length).toBe(1)
    offB()
    expect(intervals.filter((x) => !x.cleared).length).toBe(0)
  })

  test("reduced motion skips starting a timer", () => {
    reduced = true
    const a = fakeEl()
    const off = registerSpinner(a)
    expect(intervals.length).toBe(0)
    expect(a.style.transform).toBe("")
    off()
  })
})
