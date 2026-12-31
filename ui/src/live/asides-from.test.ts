import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import { markSeenIn, seenIn } from "@kiwi/app/threads.ts"
import { asidesFrom, partsHere, readTogether, shownHere, splitAsides, togetherAt } from "~/live/asides-from"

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

describe("the part of an agent's chat this device has shown without knowing what came before", () => {
  test("parts that touch become one, and a later part with a gap takes the place of the earlier one", () => {
    const room = newRoom()
    shownHere(room, "win", 20, 30)
    shownHere(room, "win", 25, 40)
    expect(partsHere(room)).toEqual({ win: { from: 20, upTo: 40 } })
    shownHere(room, "win", 60, 70)
    shownHere(room, "owl", 60, 65)
    expect(partsHere(room)).toEqual({ win: { from: 60, upTo: 70 }, owl: { from: 60, upTo: 65 } })
    expect(JSON.parse(disk.get(`kiwi:asides-here:${room}`) ?? "")).toEqual(partsHere(room))
  })

  test("nothing shown keeps nothing, and showing the same again changes nothing", () => {
    const room = newRoom()
    shownHere(room, "win", 20, 19)
    expect(partsHere(room)).toEqual({})
    shownHere(room, "win", 20, 30)
    const before = partsHere(room)
    shownHere(room, "win", 22, 30)
    expect(partsHere(room)).toBe(before)
  })

  test("it is read back from the disk, without anything that isn't a part", () => {
    const [room, broken] = [newRoom(), newRoom()]
    disk.set(`kiwi:asides-here:${room}`, JSON.stringify({ win: { from: 20, upTo: 30 }, owl: { from: "1", upTo: 2 }, fox: 7, elk: null }))
    disk.set(`kiwi:asides-here:${broken}`, "{")
    expect(partsHere(room)).toEqual({ win: { from: 20, upTo: 30 } })
    expect(partsHere(broken)).toEqual({})
  })
})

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
