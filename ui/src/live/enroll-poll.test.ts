import { afterAll, describe, expect, test } from "bun:test"

const g = globalThis as { window?: unknown }
const was = g.window
const focus: (() => void)[] = []
let calls = 0
let release: (() => void)[] = []
g.window = {
  addEventListener: (type: string, fn: () => void) => type === "focus" && focus.push(fn),
  kiwi: {
    getSnapshot: () => ({}),
    onStore: () => {},
    enrollPoll: () => {
      calls++
      return new Promise<null>((ok) => release.push(() => ok(null)))
    },
  },
}
const { enrollAsk } = await import("./account.ts")

afterAll(() => {
  g.window = was
})

const settle = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}
const answerAll = async () => {
  const now = release
  release = []
  for (const ok of now) ok()
  await settle()
}

describe("asking about new computers polls one at a time", () => {
  test("focusing the window while a poll is out doesn't start a second poll chain", async () => {
    const stop = enrollAsk.subscribe(() => {})
    expect(calls).toBe(1)
    for (let i = 0; i < 5; i++) for (const f of focus) f()
    await settle()
    expect(calls).toBe(1)
    await answerAll()
    expect(calls).toBe(2)
    await answerAll()
    expect(calls).toBe(2)
    expect(release.length).toBe(0)
    stop()
  })

  test("a check asked for during a poll waits for it, then polls once more for a fresh answer", async () => {
    const first = enrollAsk.check()
    const second = enrollAsk.check()
    const third = enrollAsk.check()
    await settle()
    const before = calls
    await answerAll()
    await first
    expect(calls).toBe(before + 1)
    await answerAll()
    await Promise.all([second, third])
    expect(calls).toBe(before + 1)
  })
})
