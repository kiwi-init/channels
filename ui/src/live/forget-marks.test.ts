import { afterAll, expect, test } from "bun:test"

import type { ChannelView, StoreSnapshot } from "@kiwi/secrets/secrets.ts"

const CODE = `mc2-${"a".repeat(22)}-${"b".repeat(16)}`
const ROOM = "room-shared"
const OTHER = "room-other"

const disk = new Map<string, string>()
const localStorage = { getItem: (k: string) => disk.get(k) ?? null, setItem: (k: string, v: string) => void disk.set(k, v), removeItem: (k: string) => void disk.delete(k) }
const maya = { code: CODE, label: "maya", pk: "pk-maya", at: 1, access: { roomId: ROOM } } as unknown as ChannelView
const snapshot = { relayUrl: "", person: null, channels: [maya], aside: [], computers: [], phones: [], pending: [], personalities: [] } as unknown as StoreSnapshot

const was = (["window", "localStorage"] as const).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: localStorage })
Object.defineProperty(globalThis, "window", { configurable: true, value: { kiwi: { getSnapshot: () => snapshot, onStore() {} }, dispatchEvent: () => true, addEventListener() {}, localStorage } })

const { markSeen, needsNow } = await import("@kiwi/channel/news.ts")
const { flushWrites } = await import("@kiwi/channel/write-behind.ts")
const { markSeenIn, roomsFrom, seenIn } = await import("@kiwi/app/threads.ts")
const { asidesFrom, partsHere, readTogether, shownHere, splitAsides, togetherAt } = await import("~/live/asides-from")
const { forgetChannel } = await import("@kiwi/channel/store.ts")
await import("~/live/unsent")
const { finishExits } = await import("~/live/unsent-exit")

afterAll(() => {
  for (const [name, had] of was) {
    if (had) Object.defineProperty(globalThis, name, had)
    else Reflect.deleteProperty(globalThis, name)
  }
})

test("who joins a channel after somebody left it on this device starts with no count and no read positions of theirs", async () => {
  for (const room of [ROOM, OTHER]) {
    markSeen(room, 9, 2)
    markSeenIn(room, { main: 9 })
    roomsFrom(room)
    splitAsides(room)
    readTogether(room, 9)
    shownHere(room, "pk-maya", "win", 7, 9)
  }
  flushWrites()
  markSeenIn(ROOM, { main: 12 })
  await forgetChannel(CODE).catch(() => {
    // This bridge can't forget a key: only what the page keeps is looked at here.
  })
  await finishExits()
  flushWrites()
  const left = (room: string) => [needsNow(room, 0, false), seenIn(room).main, asidesFrom(room), togetherAt(room), partsHere(room, "pk-maya")]
  expect(left(ROOM)).toEqual([0, undefined, undefined, 0, {}])
  const kept = [...disk].filter(([key, value]) => `${key}${value}`.includes(ROOM))
  const exits = kept.filter(([key]) => key.startsWith("kiwi:unsent:out:")).map(([, value]) => JSON.parse(value))
  expect(exits).toEqual([{ id: expect.any(String), at: expect.any(Number), who: `${ROOM}\npk-maya` }])
  expect(kept).toHaveLength(exits.length)
  expect(left(OTHER)).toEqual([2, 9, expect.any(Number), 9, { win: { from: 7, upTo: 9 } }])
})
