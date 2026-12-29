import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import { markSeenIn, seenIn } from "@kiwi/app/threads.ts"
import { asidesFrom, settleAsides } from "~/live/asides-from"

const before = globalThis.localStorage
let disk: Map<string, string>
let rooms = 0
const newRoom = (): string => `asides-${++rooms}`

beforeEach(() => {
  disk = new Map()
  const storage = { getItem: (k: string) => disk.get(k) ?? null, setItem: (k: string, v: string) => void disk.set(k, v) }
  Object.defineProperty(globalThis, "localStorage", { configurable: true, writable: true, value: storage })
})

afterEach(() => Object.defineProperty(globalThis, "localStorage", { configurable: true, writable: true, value: before }))

describe("from where another agent's posts count as unread in its own chat", () => {
  test("it is what was read when the chats were first split, and reading on doesn't move it", () => {
    const room = newRoom()
    markSeenIn(room, { main: 30 })
    expect(asidesFrom(room)).toBeUndefined()
    settleAsides(room, true)
    markSeenIn(room, { main: 50 })
    settleAsides(room, true)
    expect(asidesFrom(room)).toBe(30)
    expect(disk.get(`kiwi:asides-from:${room}`)).toBe("30")
  })

  test("a channel with more marks than are kept has it once and for all, outside of them", () => {
    const room = newRoom()
    markSeenIn(room, Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`task:${i}`, 1000 + i])))
    const seen = seenIn(room)
    settleAsides(room, true)
    settleAsides(room, true)
    expect(asidesFrom(room)).toBe(0)
    expect(seenIn(room)).toBe(seen)
  })

  test("while everything is in one chat, in the classic look or without an orchestrator, none is set: the first split starts from what was read there", () => {
    const room = newRoom()
    markSeenIn(room, { main: 10 })
    settleAsides(room, false)
    expect(asidesFrom(room)).toBeUndefined()
    markSeenIn(room, { main: 20 })
    settleAsides(room, false)
    settleAsides(room, true)
    expect(asidesFrom(room)).toBe(20)
  })

  test("back in one chat, what is read there counts as read after the next split, and nothing is forgotten", () => {
    const room = newRoom()
    markSeenIn(room, { main: 20 })
    settleAsides(room, true)
    settleAsides(room, false)
    expect(asidesFrom(room)).toBe(20)
    markSeenIn(room, { main: 40 })
    settleAsides(room, false)
    settleAsides(room, true)
    expect(asidesFrom(room)).toBe(40)
  })
})
