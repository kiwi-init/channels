import { afterAll, afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test"

import { subscribeNow } from "~/kit/time"

const SWAPPED = ["document", "setInterval", "clearInterval"] as const
const saved = new Map(SWAPPED.map((name) => [name, Reflect.get(globalThis, name)]))

let hidden = false
let at = 1_000_000
let intervals: { id: number; every: number; tick: () => void; cleared: boolean }[] = []
let listeners: (() => void)[] = []

const setHidden = (next: boolean): void => {
  hidden = next
  for (const l of [...listeners]) l()
}

const fire = (every: number, step = every): void => {
  at += step
  setSystemTime(new Date(at))
  for (const item of [...intervals]) {
    if (!item.cleared && item.every === every) item.tick()
  }
}

beforeEach(() => {
  hidden = false
  at = 1_000_000
  intervals = []
  listeners = []
  setSystemTime(new Date(at))
  Reflect.set(globalThis, "document", {
    get hidden() {
      return hidden
    },
    addEventListener: (_: string, listener: () => void) => void listeners.push(listener),
    removeEventListener: (_: string, listener: () => void) => void (listeners = listeners.filter((l) => l !== listener)),
  })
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

describe("shared useNow clock", () => {
  test("multiple subscribers at the same interval share one timer and one visibility listener", () => {
    const seenA: number[] = []
    const seenB: number[] = []
    const offA = subscribeNow(1_000, (n) => seenA.push(n))
    const offB = subscribeNow(1_000, (n) => seenB.push(n))
    expect(intervals.filter((x) => !x.cleared).length).toBe(1)
    expect(listeners.length).toBe(1)
    fire(1_000)
    expect(seenA).toEqual([1_001_000])
    expect(seenB).toEqual([1_001_000])
    offA()
    expect(intervals.filter((x) => !x.cleared).length).toBe(1)
    offB()
    expect(intervals.filter((x) => !x.cleared).length).toBe(0)
    expect(listeners.length).toBe(0)
  })

  test("hiding the document pauses the timer and showing it ticks once and resumes", () => {
    const seen: number[] = []
    const off = subscribeNow(1_000, (n) => seen.push(n))
    expect(intervals.filter((x) => !x.cleared).length).toBe(1)
    setHidden(true)
    expect(intervals.filter((x) => !x.cleared).length).toBe(0)
    fire(1_000)
    expect(seen).toEqual([])
    at += 5_000
    setSystemTime(new Date(at))
    setHidden(false)
    expect(seen).toEqual([1_006_000])
    expect(intervals.filter((x) => !x.cleared).length).toBe(1)
    off()
  })
})
