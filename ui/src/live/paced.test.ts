import { afterEach, describe, expect, jest, test } from "bun:test"
import { askAgain, FOCUS_GAP_MS, paced, SOON_MS } from "~/live/paced"

const tick = () => new Promise<void>((done) => setTimeout(done, 0))

describe("what a window focus reloads is asked for once, not on every focus (T1782)", () => {
  test("ten focuses in a row are one call", async () => {
    let calls = 0
    let at = 0
    const got: number[] = []
    const load = paced(
      async () => ++calls,
      (n) => void got.push(n),
      FOCUS_GAP_MS,
      () => at
    )
    for (let i = 0; i < 10; i++) load()
    await tick()
    for (let i = 0; i < 10; i++) load()
    await tick()
    expect(calls).toBe(1)
    expect(got).toEqual([1])
    at = FOCUS_GAP_MS
    load()
    await tick()
    expect(calls).toBe(2)
    expect(got).toEqual([1, 2])
  })

  test("a focus while the first call is still out doesn't start a second", async () => {
    let calls = 0
    let answer: (n: number) => void = () => {}
    const load = paced(
      () => new Promise<number>((done) => ((calls += 1), (answer = done))),
      () => {},
      0,
      () => 0
    )
    load()
    load()
    expect(calls).toBe(1)
    answer(1)
    await tick()
    load()
    expect(calls).toBe(2)
  })

  test("a call that failed is tried again at the next focus", async () => {
    let calls = 0
    const got: string[] = []
    const load = paced(
      async () => {
        if (++calls === 1) throw new Error("the daemon is starting")
        return "seats"
      },
      (v) => void got.push(v),
      FOCUS_GAP_MS,
      () => 0
    )
    load()
    await tick()
    load()
    await tick()
    expect(calls).toBe(2)
    expect(got).toEqual(["seats"])
  })
})

describe("an answer that says when to ask again", () => {
  afterEach(() => void jest.useRealTimers())

  const pass = async (times: number) => {
    for (let i = 0; i < times; i++) {
      jest.advanceTimersByTime(SOON_MS)
      await Promise.resolve()
      await Promise.resolve()
    }
  }

  test("is asked for again until it's settled, and the repeats are marked", async () => {
    jest.useFakeTimers()
    const asked: boolean[] = []
    const asking = askAgain(async (again) => (asked.push(again) < 3 ? SOON_MS : null))
    asking.load()
    await pass(0)
    expect(asked).toEqual([false])
    await Promise.resolve()
    await pass(10)
    expect(asked).toEqual([false, true, true])
  })

  test("stops after eight repeats, and at once when it's stopped", async () => {
    jest.useFakeTimers()
    let calls = 0
    const asking = askAgain(async () => (calls++, SOON_MS))
    asking.load()
    await Promise.resolve()
    await pass(20)
    expect(calls).toBe(9)
    asking.load()
    await Promise.resolve()
    asking.stop()
    await pass(5)
    expect(calls).toBe(10)
  })
})
