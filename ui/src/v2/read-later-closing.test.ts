import { afterAll, expect, test } from "bun:test"

const disk = new Map<string, string>()
const localStorage = { getItem: (k: string) => disk.get(k) ?? null, setItem: (k: string, v: string) => void disk.set(k, v), removeItem: (k: string) => void disk.delete(k) }
const page = Object.assign(new EventTarget(), { localStorage })
const was = (["window", "document", "localStorage"] as const).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: localStorage })
Object.defineProperty(globalThis, "window", { configurable: true, value: page })
Object.defineProperty(globalThis, "document", { configurable: true, value: Object.assign(new EventTarget(), { hidden: false }) })

const { markSeenIn, READ_FLOOR } = await import("@kiwi/app/threads.ts")
const { markSeenTo } = await import("@kiwi/channel/news.ts")
const { readerOf } = await import("@kiwi/channel/reader.ts")
const { readLater } = await import("~/v2/read-later")

afterAll(() => {
  for (const [name, had] of was) {
    if (had) Object.defineProperty(globalThis, name, had)
    else Reflect.deleteProperty(globalThis, name)
  }
})

test("Mark all as read is on the disk when the window closes while Undo is still offered (#3828)", () => {
  const readOf = (code: string) => {
    const reader = readerOf(code, "pk-jow")
    return () => {
      markSeenIn(reader, { [READ_FLOOR]: 30 })
      markSeenTo(reader, 30)
    }
  }
  readLater(
    ["a", "b"].map((code) => ({ code, run: readOf(code) })),
    60_000
  )
  expect([...disk]).toEqual([])
  page.dispatchEvent(new Event("pagehide"))
  const kept = (key: string) => JSON.parse(disk.get(key) ?? "null")
  expect(["a", "b"].map((code) => kept(`mc.places-seen.${code}:pk-jow`))).toEqual([{ [READ_FLOOR]: 30 }, { [READ_FLOOR]: 30 }])
  expect(kept("mc.news")).toEqual({ "a:pk-jow": { seen: 30, needs: 0 }, "b:pk-jow": { seen: 30, needs: 0 } })
})
