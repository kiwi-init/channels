import { afterEach, beforeEach, expect, jest, test } from "bun:test"

import { readUpTo } from "~/live/read-up-to"

beforeEach(() => void jest.useFakeTimers())
afterEach(() => void jest.useRealTimers())

const pass = async (ms: number) => {
  jest.advanceTimersByTime(ms)
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

test("it waits as long as the message before is the last one read, however long that takes", async () => {
  let head = 6
  let done = false
  void readUpTo(() => ({ state: { head } }), 7).then(() => (done = true))
  for (let i = 0; i < 400; i++) await pass(50)
  expect(done).toBe(false)
  head = 7
  await pass(50)
  expect(done).toBe(true)
})

test("what was read up to that message or past it is enough at once", async () => {
  await readUpTo(() => ({ state: { head: 7 } }), 7)
  await readUpTo(() => ({ state: { head: 9 } }), 7)
})

test("a channel that isn't open is waited for", async () => {
  let run: { state: { head: number } } | null = null
  let done = false
  void readUpTo(() => run, 7).then(() => (done = true))
  await pass(5_000)
  expect(done).toBe(false)
  run = { state: { head: 7 } }
  await pass(1_000)
  expect(done).toBe(true)
})
