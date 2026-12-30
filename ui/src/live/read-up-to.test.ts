import { afterEach, beforeEach, expect, jest, test } from "bun:test"

import { readSent } from "~/live/read-up-to"

beforeEach(() => void jest.useFakeTimers())
afterEach(() => void jest.useRealTimers())

const pass = async (ms: number) => {
  jest.advanceTimersByTime(ms)
  for (let i = 0; i < 8; i++) await Promise.resolve()
}
const unasked = () => Promise.reject(new Error("the number was known"))

test("it waits as long as the message before is the last one read, however long that takes", async () => {
  let head = 6
  let done = false
  void readSent(7, unasked, () => ({ state: { head } })).then(() => (done = true))
  for (let i = 0; i < 400; i++) await pass(50)
  expect(done).toBe(false)
  head = 7
  await pass(50)
  expect(done).toBe(true)
})

test("what was read up to that message or past it is enough at once, and so is nothing sent", async () => {
  await readSent(7, unasked, () => ({ state: { head: 7 } }))
  await readSent(7, unasked, () => ({ state: { head: 9 } }))
  await readSent(null, unasked, () => ({ state: { head: 0 } }))
  await readSent(false, unasked, () => ({ state: { head: 0 } }))
})

test("a channel that isn't open is waited for", async () => {
  let run: { state: { head: number } } | null = null
  let done = false
  void readSent(7, unasked, () => run).then(() => (done = true))
  await pass(5_000)
  expect(done).toBe(false)
  run = { state: { head: 7 } }
  await pass(1_000)
  expect(done).toBe(true)
})

test("an older app that only says yes: the relay is asked again until it answers, then read up to there", async () => {
  let read = 6
  let asked = 0
  let done = false
  const head = () => (++asked < 3 ? Promise.reject(new Error("offline")) : Promise.resolve(7))
  void readSent(true, head, () => ({ state: { head: read } })).then(() => (done = true))
  await pass(0)
  expect([asked, done]).toEqual([1, false])
  await pass(1_000)
  await pass(1_000)
  expect([asked, done]).toEqual([3, false])
  await pass(5_000)
  expect(done).toBe(false)
  read = 7
  await pass(50)
  expect([asked, done]).toEqual([3, true])
})
