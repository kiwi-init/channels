import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import { markSeenIn, seenIn } from "@kiwi/app/threads.ts"
import { readerOf } from "@kiwi/channel/reader.ts"
import { asidesFrom, readTogether, splitAsides, togetherAt } from "~/live/asides-from"

const before = globalThis.localStorage
let disk: Map<string, string>
let rooms = 0
const newReader = () => readerOf(`asides-${++rooms}`, "pk-jow")

beforeEach(() => {
  disk = new Map()
  const storage = { getItem: (k: string) => disk.get(k) ?? null, setItem: (k: string, v: string) => void disk.set(k, v) }
  Object.defineProperty(globalThis, "localStorage", { configurable: true, writable: true, value: storage })
})

afterEach(() => Object.defineProperty(globalThis, "localStorage", { configurable: true, writable: true, value: before }))

describe("from where another agent's posts count as unread in its own chat", () => {
  test("it is what was read when the chats were first split, and reading on doesn't move it", () => {
    const reader = newReader()
    markSeenIn(reader, { main: 30 })
    expect(asidesFrom(reader)).toBeUndefined()
    splitAsides(reader)
    markSeenIn(reader, { main: 50 })
    splitAsides(reader)
    expect(asidesFrom(reader)).toBe(30)
    expect(disk.get(`kiwi:asides-from:${reader}`)).toBe("30")
  })

  test("a channel with more marks than are kept has it once and for all, outside of them", () => {
    const reader = newReader()
    markSeenIn(reader, Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`task:${i}`, 1000 + i])))
    const seen = seenIn(reader)
    splitAsides(reader)
    splitAsides(reader)
    expect(asidesFrom(reader)).toBe(0)
    expect(seenIn(reader)).toBe(seen)
  })

  test("before the first split none is set: it starts from what was read in the one chat", () => {
    const reader = newReader()
    markSeenIn(reader, { main: 10 })
    readTogether(reader, 10)
    expect(asidesFrom(reader)).toBeUndefined()
    markSeenIn(reader, { main: 20 })
    splitAsides(reader)
    expect(asidesFrom(reader)).toBe(20)
  })

  test("what is read in one chat is kept beside it, only on this device, and never moves down", () => {
    const reader = newReader()
    markSeenIn(reader, { main: 20, "aside:win": 10 })
    splitAsides(reader)
    readTogether(reader, 40)
    readTogether(reader, 30)
    expect([asidesFrom(reader), togetherAt(reader)]).toEqual([20, 40])
    expect(disk.get(`kiwi:asides-together:${reader}`)).toBe("40")
    expect(seenIn(reader)).toEqual({ main: 20, "aside:win": 10 })
  })
})
