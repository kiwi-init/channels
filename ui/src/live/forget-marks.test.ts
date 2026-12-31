import { afterAll, expect, test } from "bun:test"

import type { Reader } from "@kiwi/channel/reader.ts"
import type { ChannelView, StoreSnapshot } from "@kiwi/secrets/secrets.ts"

const CODE = `mc2-${"a".repeat(22)}-${"b".repeat(16)}`
const ROOM = "room-shared"
const OTHER = "room-other"

let publish: (next: StoreSnapshot) => void = () => {}
const disk = new Map<string, string>()
const localStorage = { getItem: (k: string) => disk.get(k) ?? null, setItem: (k: string, v: string) => void disk.set(k, v), removeItem: (k: string) => void disk.delete(k) }
const maya = { code: CODE, label: "maya", pk: "pk-maya", at: 1, access: { roomId: ROOM } } as unknown as ChannelView
const sam = { ...maya, label: "sam", pk: "pk-sam" }
const snapshot = { relayUrl: "", person: null, channels: [maya], aside: [], computers: [], phones: [], pending: [], personalities: [] } as unknown as StoreSnapshot

const was = (["window", "localStorage"] as const).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: localStorage })
Object.defineProperty(globalThis, "window", {
  configurable: true,
  value: { kiwi: { getSnapshot: () => snapshot, onStore: (on: typeof publish) => void (publish = on) }, dispatchEvent: () => true, addEventListener() {}, localStorage },
})

const { markSeen, needsNow, rowNews } = await import("@kiwi/channel/news.ts")
const { flushWrites, pendingWrite } = await import("@kiwi/channel/write-behind.ts")
const { markSeenIn, READ_FLOOR, roomsFrom, seenIn } = await import("@kiwi/app/threads.ts")
const { asidesFrom, noteShown, readTogether, shownHere, splitAsides, togetherAt } = await import("~/live/asides-from")
const { forgetChannel } = await import("@kiwi/channel/store.ts")
await import("~/live/unsent")
const { readerOf } = await import("@kiwi/channel/reader.ts")
const { finishExits } = await import("~/live/unsent-exit")
const { makeActions } = await import("~/live/actions")
const { flushReads, readLater } = await import("~/v2/read-later")

const startsUnread = (room: string, head: number): boolean => rowNews({ room, head }, JSON.parse(pendingWrite("mc.news") ?? disk.get("mc.news") ?? "{}"), null).fresh

afterAll(() => {
  for (const [name, had] of was) {
    if (had) Object.defineProperty(globalThis, name, had)
    else Reflect.deleteProperty(globalThis, name)
  }
})

function readAll(reader: Reader, upTo: number): void {
  markSeenIn(reader, { main: upTo })
  roomsFrom(reader)
  splitAsides(reader)
  readTogether(reader, upTo)
  noteShown(reader, [7])
}

const left = (reader: Reader) => [seenIn(reader).main, asidesFrom(reader), togetherAt(reader), [...shownHere(reader)]]

async function leave(): Promise<void> {
  flushWrites()
  await forgetChannel(CODE).catch(() => {
    // This bridge can't forget a key: only what the page keeps is looked at here.
  })
  await finishExits()
  flushWrites()
}

test("who joins a channel after somebody left it on this device starts with no count and no read positions of theirs", async () => {
  for (const room of [ROOM, OTHER]) {
    markSeen(room, 9, 2)
    readAll(readerOf(room, "pk-maya"), 9)
  }
  flushWrites()
  markSeenIn(readerOf(ROOM, "pk-maya"), { main: 12 })
  await leave()
  expect([needsNow(ROOM, 0, false), ...left(readerOf(ROOM, "pk-maya"))]).toEqual([0, undefined, undefined, 0, []])
  const kept = [...disk].filter(([key, value]) => `${key}${value}`.includes(ROOM))
  const exits = kept.filter(([key]) => key.startsWith("kiwi:unsent:out:")).map(([, value]) => JSON.parse(value))
  expect(exits).toEqual([{ id: expect.any(String), at: expect.any(Number), who: `${ROOM}\npk-maya` }])
  expect(kept).toHaveLength(exits.length)
  expect([needsNow(OTHER, 0, false), ...left(readerOf(OTHER, "pk-maya"))]).toEqual([2, 9, expect.any(Number), 9, [7]])
})

const twoSeats = (room: string) => {
  const [first, second] = [
    { ...sam, at: 1 },
    { ...maya, at: 2 },
  ].map((c) => ({ ...c, access: { roomId: room } }) as unknown as ChannelView)
  if (!first || !second) throw new Error("two seats")
  return { first, second }
}
const keysOf = (room: string) => [...disk.keys()].filter((key) => key.includes(room) && !key.startsWith("kiwi:unsent:out:"))

test("leaving with one of two accounts on this device keeps what the other one read, its older marks and its dot (#3808)", async () => {
  const room = "room-two"
  const { first, second } = twoSeats(room)
  publish({ ...snapshot, channels: [second, first] })
  markSeen(room, 9, 2)
  readAll(readerOf(room, "pk-maya"), 9)
  disk.set(`mc.places-sent.${room}`, "2:1")
  await leave()
  expect(left(readerOf(room, "pk-maya"))).toEqual([undefined, undefined, 0, []])
  expect([needsNow(room, 0, false), disk.get(`mc.places-sent.${room}`)]).toEqual([2, "2:1"])
  publish({ ...snapshot, channels: [first] })
  readAll(readerOf(room, "pk-sam"), 5)
  expect(disk.get(`mc.places-sent.${room}:pk-sam`)).toBe("2:1")
  await leave()
  expect([needsNow(room, 0, false), ...left(readerOf(room, "pk-sam"))]).toEqual([0, undefined, undefined, 0, []])
  expect(keysOf(room)).toEqual([])
})

test("Mark all as read counts for the account it was pressed with, also when another one is open by then, and for nobody once that one left (#3808)", async () => {
  const room = "room-later"
  const { first, second } = twoSeats(room)
  const floors = () => ["pk-maya", "pk-sam"].map((pk) => seenIn(readerOf(room, pk))[READ_FLOOR])
  const press = () => readLater([{ code: CODE, run: makeActions().channelReadLater(CODE, 30) }], 60_000)
  publish({ ...snapshot, channels: [second, first] })
  markSeen(room, 4, 0)
  press()
  publish({ ...snapshot, channels: [first, second] })
  flushReads()
  expect([floors(), startsUnread(room, 30)]).toEqual([[30, undefined], true])
  press()
  await leave()
  publish({ ...snapshot, channels: [second] })
  flushReads()
  expect(floors()).toEqual([30, undefined])
  makeActions().channelReadLater(CODE, 40)()
  expect([floors(), startsUnread(room, 40)]).toEqual([[40, undefined], false])
})
