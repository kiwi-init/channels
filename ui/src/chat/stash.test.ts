import { afterAll, beforeEach, expect, test } from "bun:test"

const disk = new Map<string, string>()
let isFull = false
const was = Object.getOwnPropertyDescriptor(globalThis, "localStorage")
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (k: string) => disk.get(k) ?? null,
    setItem: (k: string, v: string) => {
      if (isFull) throw new Error("QuotaExceededError")
      disk.set(k, v)
    },
    removeItem: (k: string) => void disk.delete(k),
    key: (i: number) => [...disk.keys()][i] ?? null,
    get length() {
      return disk.size
    },
  },
})
const { linesNow, park, stashText } = await import("~/chat/stash")

afterAll(() => {
  if (was) Object.defineProperty(globalThis, "localStorage", was)
  else Reflect.deleteProperty(globalThis, "localStorage")
})

let box = ""
let boxes = 0
beforeEach(() => {
  isFull = false
  box = `c:{"kind":"room","room":"r${++boxes}"}:`
})

const line = (id: string, text: string, at = 1) => ({ id, text, at })
const elsewhere = (id: string, text: string, at: number) => disk.set(`kiwi:stash:${box}\n${id}`, JSON.stringify({ text, at }))
const texts = () => linesNow(box).map((one) => one.text)

test("a line another window added stays, whatever this window adds", () => {
  park(box, line("a", "first"))
  elsewhere("b", "from the other window", 2)
  park(box, line("c", "third", 3))
  expect(texts()).toEqual(["third", "from the other window", "first"])
})

test("a line that can't be saved is refused, and nothing else changes", () => {
  park(box, line("a", "first"))
  isFull = true
  expect(park(box, line("b", "no room", 2))).toBe(false)
  expect(texts()).toEqual(["first"])
})

test("a message that came back is kept in this window when the disk is full, and saved once there is room", () => {
  isFull = true
  stashText(box, "came back")
  expect([texts(), [...disk.keys()].filter((k) => k.includes(box))]).toEqual([["came back"], []])
  isFull = false
  stashText(box, "later")
  expect(texts()).toEqual(["later", "came back"])
  expect([...disk.keys()].filter((k) => k.includes(box))).toHaveLength(2)
})

test("the 20 newest lines are kept, and a full stash loses one line at a time", () => {
  for (let i = 0; i < 25; i++) park(box, line(`l${i}`, `line ${i}`, i + 1))
  expect(texts()).toHaveLength(25)
  stashText(box, "newest")
  expect([texts().length, texts()[0], texts().at(-1)]).toEqual([25, "newest", "line 1"])
})

test("a line just put there is never the one that goes, also when the clock went back and another window filled the stash", () => {
  const ahead = Date.now() + 86_400_000
  for (let i = 0; i < 20; i++) elsewhere(`x${i}`, `line ${i}`, ahead + i)
  stashText(box, "typed now")
  expect([texts().length, texts()[0], texts().at(-1)]).toEqual([20, "typed now", "line 1"])
})
