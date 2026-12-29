import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import { markSeenIn, seenIn } from "@kiwi/app/threads.ts"
import { asidesFrom, splitAsides, takeOver } from "~/live/asides-from"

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
    takeOver(room, () => ({ "aside:win": 5 }))
    expect(asidesFrom(room)).toBeUndefined()
    markSeenIn(room, { main: 20 })
    splitAsides(room)
    expect(asidesFrom(room)).toBe(20)
  })

  test("what was read before the posts had marks of their own is taken over once", () => {
    const room = newRoom()
    disk.set(`kiwi:asides-from:${room}`, "10")
    takeOver(room, () => ({ "aside:win": 20 }))
    takeOver(room, () => ({ "aside:win": 90 }))
    expect(seenIn(room)).toEqual({ "aside:win": 20, asides: 10 })
    expect(asidesFrom(room)).toBe(10)
  })

  test("a device that splits later starts where another one of the same person did, not where the orchestrator's chat was read since", () => {
    const room = newRoom()
    markSeenIn(room, { main: 30, asides: 10 })
    splitAsides(room)
    expect(asidesFrom(room)).toBe(10)
  })

  test("reading an old chat of an agent sticks with 499 newer marks", () => {
    const room = newRoom()
    markSeenIn(room, Object.fromEntries(Array.from({ length: 499 }, (_, i) => [`task:${i}`, 1000 + i])))
    const read = { "dm:jow~win": 20, "aside:win": 20 }
    markSeenIn(room, read)
    const seen = seenIn(room)
    expect(seen).toMatchObject(read)
    markSeenIn(room, read)
    expect(seenIn(room)).toBe(seen)
  })
})
