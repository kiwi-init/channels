import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import { markSeenIn, seenIn } from "@kiwi/app/threads.ts"
import { asidesFrom, readTogether, splitAsides, togetherAt } from "~/live/asides-from"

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
    splitAsides(room)
    markSeenIn(room, { main: 50 })
    splitAsides(room)
    expect(asidesFrom(room)).toBe(30)
    expect(disk.get(`kiwi:asides-from:${room}`)).toBe("30")
  })

  test("a channel with more marks than are kept has it once and for all, outside of them", () => {
    const room = newRoom()
    markSeenIn(room, Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`task:${i}`, 1000 + i])))
    const seen = seenIn(room)
    splitAsides(room)
    splitAsides(room)
    expect(asidesFrom(room)).toBe(0)
    expect(seenIn(room)).toBe(seen)
  })

  test("before the first split none is set: it starts from what was read in the one chat", () => {
    const room = newRoom()
    markSeenIn(room, { main: 10 })
    readTogether(room, 10)
    expect(asidesFrom(room)).toBeUndefined()
    markSeenIn(room, { main: 20 })
    splitAsides(room)
    expect(asidesFrom(room)).toBe(20)
  })

  test("what is read in one chat is kept beside it, only on this device, and never moves down", () => {
    const room = newRoom()
    markSeenIn(room, { main: 20, "aside:win": 10 })
    splitAsides(room)
    readTogether(room, 40)
    readTogether(room, 30)
    expect([asidesFrom(room), togetherAt(room)]).toEqual([20, 40])
    expect(disk.get(`kiwi:asides-together:${room}`)).toBe("40")
    expect(seenIn(room)).toEqual({ main: 20, "aside:win": 10 })
  })
})
