import { describe, expect, test } from "bun:test"

import { keepAsking } from "~/live/keep-asking"

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe("asking until there is an answer", () => {
  test("waits longer after each miss, up to a limit, and stops at the answer", async () => {
    const at: number[] = []
    const asking = keepAsking(
      async () => {
        at.push(performance.now())
        if (at.length === 2) throw new Error("offline")
        return at.length === 5
      },
      10,
      40
    )
    asking.now()
    await sleep(250)
    expect(at).toHaveLength(5)
    const gaps = at.slice(1).map((t, i) => t - at[i]!)
    expect(gaps[1]!).toBeGreaterThan(gaps[0]!)
    expect(gaps[2]!).toBeGreaterThan(gaps[1]!)
    expect(gaps[3]!).toBeLessThan(75)
    asking.now()
    await sleep(20)
    expect(at).toHaveLength(5)
  })

  test("asked for while one is out, it asks once more right after, never two at once", async () => {
    let out = 0
    let most = 0
    let asked = 0
    const asking = keepAsking(async () => {
      asked++
      most = Math.max(most, ++out)
      await sleep(10)
      out--
      return false
    }, 10_000)
    asking.now()
    asking.now()
    asking.now()
    await sleep(60)
    expect(asked).toBe(2)
    expect(most).toBe(1)
    asking.stop()
    asking.now()
    await sleep(20)
    expect(asked).toBe(2)
  })
})
