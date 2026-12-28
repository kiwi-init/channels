import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test"

import { keepAsking } from "~/live/keep-asking"

beforeEach(() => void jest.useFakeTimers())
afterEach(() => void jest.useRealTimers())

const settled = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

describe("asking until there is an answer", () => {
  test("waits longer after each miss, up to a limit, and stops at the answer", async () => {
    let second = 0
    const at: number[] = []
    const asking = keepAsking(async () => {
      at.push(second)
      if (at.length === 2) throw new Error("offline")
      return at.length === 7
    })
    const pass = async (seconds: number) => {
      for (const end = second + seconds; second < end;) {
        second++
        jest.advanceTimersByTime(1_000)
        await settled()
      }
    }
    asking.now()
    await settled()
    await pass(300)
    expect(at).toEqual([0, 2, 6, 14, 30, 60, 90])
    asking.now()
    await pass(60)
    expect(at).toHaveLength(7)
  })

  test("asked for while one is out, it asks once more right after, never two at once", async () => {
    const out: ((answer: boolean) => void)[] = []
    const asking = keepAsking(() => new Promise((done) => out.push(done)))
    asking.now()
    asking.now()
    asking.now()
    expect(out).toHaveLength(1)
    out[0]?.(false)
    await settled()
    expect(out).toHaveLength(2)
    out[1]?.(false)
    await settled()
    expect(out).toHaveLength(2)
    asking.stop()
    asking.now()
    jest.advanceTimersByTime(60_000)
    await settled()
    expect(out).toHaveLength(2)
  })
})
