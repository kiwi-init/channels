import { afterAll, expect, test } from "bun:test"

const g = globalThis as { window?: unknown; document?: unknown; setTimeout: typeof setTimeout }
const was = { window: g.window, document: g.document, setTimeout: g.setTimeout }
const shown: (() => void)[] = []
const delays: number[] = []
let calls = 0
const page = { hidden: false, addEventListener: (type: string, fn: () => void) => type === "visibilitychange" && shown.push(fn) }
g.document = page
g.window = {
  addEventListener: () => {},
  kiwi: {
    getSnapshot: () => ({}),
    onStore: () => {},
    enrollPoll: () => {
      calls++
      return Promise.resolve(null)
    },
  },
}
g.setTimeout = ((_fn: () => void, ms: number) => {
  delays.push(ms)
  return 0
}) as unknown as typeof setTimeout
const { enrollAsk } = await import("./account.ts")

afterAll(() => {
  g.window = was.window
  g.document = was.document
  g.setTimeout = was.setTimeout
})

const settle = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

test("asking about new computers slows to every 5 minutes while the window is hidden, and catches up when it's shown", async () => {
  const stop = enrollAsk.subscribe(() => {})
  await settle()
  expect(delays.at(-1)).toBe(20_000)
  page.hidden = true
  await enrollAsk.check()
  await settle()
  expect(delays.at(-1)).toBe(5 * 60_000)
  const before = calls
  page.hidden = false
  for (const fn of shown) fn()
  await settle()
  expect(calls).toBe(before + 1)
  expect(delays.at(-1)).toBe(20_000)
  stop()
})
