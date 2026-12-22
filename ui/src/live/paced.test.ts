import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test"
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
  beforeEach(() => void jest.useFakeTimers())
  afterEach(() => void jest.useRealTimers())

  const settle = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve()
  }
  const pass = async (times: number) => {
    for (let i = 0; i < times; i++) {
      jest.advanceTimersByTime(SOON_MS)
      await settle()
    }
  }

  test("is asked for again until it's settled, and the repeats are marked", async () => {
    const asked: boolean[] = []
    askAgain(async (again) => (asked.push(again) < 3 ? SOON_MS : null)).load()
    await settle()
    expect(asked).toEqual([false])
    await pass(10)
    expect(asked).toEqual([false, true, true])
  })

  test("stops after eight repeats, and at once when it's stopped", async () => {
    let calls = 0
    const asking = askAgain(async () => (calls++, SOON_MS))
    asking.load()
    await settle()
    await pass(20)
    expect(calls).toBe(9)
    asking.load()
    await settle()
    asking.stop()
    await pass(5)
    expect(calls).toBe(10)
  })

  test("a refused ask is tried again soon, and stops at the first answer", async () => {
    let calls = 0
    askAgain(async () => {
      if (++calls < 3) throw new Error("refused")
      return null
    }).load()
    await settle()
    expect(calls).toBe(1)
    await pass(10)
    expect(calls).toBe(3)
  })

  test("refusals share the eight repeats", async () => {
    let calls = 0
    askAgain(async () => {
      calls++
      throw new Error("refused")
    }).load()
    await settle()
    await pass(20)
    expect(calls).toBe(9)
  })

  test("loads while one is out become one more full load once it's back, never two at a time", async () => {
    const asked: boolean[] = []
    const answers: ((wait: number | null) => void)[] = []
    const asking = askAgain((again) => (asked.push(again), new Promise((done) => void answers.push(done))))
    asking.load()
    asking.load()
    asking.load()
    expect(asked).toEqual([false])
    answers[0]?.(SOON_MS)
    await settle()
    expect(asked).toEqual([false, false])
    answers[1]?.(null)
    await settle()
    await pass(5)
    expect(asked).toEqual([false, false])
  })

  test("a load while a repeat is due takes its place", async () => {
    const asked: boolean[] = []
    const asking = askAgain(async (again) => (asked.push(again) === 1 ? SOON_MS : null))
    asking.load()
    await settle()
    asking.load()
    await settle()
    await pass(5)
    expect(asked).toEqual([false, false])
  })

  test("an answer after stop asks nothing more", async () => {
    let calls = 0
    let answer: (wait: number | null) => void = () => {}
    const asking = askAgain(() => (calls++, new Promise((done) => (answer = done))))
    asking.load()
    asking.load()
    asking.stop()
    answer(SOON_MS)
    await settle()
    await pass(5)
    expect(calls).toBe(1)
  })
})
