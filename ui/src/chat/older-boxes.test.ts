import { afterAll, beforeEach, expect, test } from "bun:test"

const shelf = () => {
  const held = new Map<string, string>()
  const state = { room: Infinity }
  return {
    held,
    state,
    getItem: (k: string) => held.get(k) ?? null,
    setItem: (k: string, v: string) => {
      const used = [...held].reduce((sum, [key, value]) => sum + (key === k ? 0 : key.length + value.length), 0)
      if (used + k.length + v.length > state.room) throw new Error("QuotaExceededError")
      held.set(k, v)
    },
    removeItem: (k: string) => void held.delete(k),
    key: (i: number) => [...held.keys()][i] ?? null,
    get length() {
      return held.size
    },
  }
}
const disk = shelf()
const session = shelf()
const was = (["localStorage", "sessionStorage"] as const).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: disk })
Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: session })
const { drafts } = await import("~/chat/drafts")
const { dropLine, linesNow, park, stashText } = await import("~/chat/stash")
const { takeNotice, takeOlder } = await import("~/chat/older")

afterAll(() => {
  for (const [name, had] of was) {
    if (had) Object.defineProperty(globalThis, name, had)
    else Reflect.deleteProperty(globalThis, name)
  }
})

let box = ""
let boxes = 0
beforeEach(() => {
  disk.state.room = Infinity
  drafts.flush()
  disk.held.clear()
  session.held.clear()
  box = `c:{"kind":"room","room":"o${++boxes}"}:`
})

const saved = () => [...disk.held].filter(([k]) => k.startsWith("kiwi:draft:")).map(([k, v]) => [k.slice("kiwi:draft:".length), (JSON.parse(v) as { text: string }).text])
const older = (all: object) => disk.held.set("kiwi:drafts", JSON.stringify(all))
const stashed = () => linesNow(box).map((line) => line.text)

test("drafts of the older app, also those in the session copy, come into their boxes once", async () => {
  older({ [box]: "newer", [`${box}7`]: "in a thread" })
  session.held.set("kiwi:drafts", JSON.stringify({ [`${box}8`]: "from the session" }))
  await takeOlder()
  expect(saved()).toEqual([
    [box, "newer"],
    [`${box}7`, "in a thread"],
    [`${box}8`, "from the session"],
  ])
  expect([disk.held.has("kiwi:drafts"), session.held.size]).toEqual([false, 0])
  expect(drafts.get(`${box}8`)).toBe("from the session")
})

test("a box somebody typed in meanwhile keeps its words, also when it is empty again: the older ones go to its stash", async () => {
  older({ [box]: "older words" })
  drafts.set(box, "typed just now")
  drafts.set(box, "")
  await takeOlder()
  expect([drafts.get(box), stashed(), disk.held.has("kiwi:drafts")]).toEqual(["", ["older words"], false])
})

test("what was copied before a crash is not copied again", async () => {
  older({ [box]: "half a thought" })
  await takeOlder()
  older({ [box]: "half a thought" })
  disk.held.set("kiwi:stash", JSON.stringify({ [box]: [{ text: "parked", at: 5 }] }))
  park(box, { id: "copied", text: "parked", at: 5 })
  await takeOlder()
  expect([drafts.get(box), stashed(), disk.held.has("kiwi:drafts"), disk.held.has("kiwi:stash")]).toEqual(["half a thought", ["parked"], false, false])
})

test("the notice about words that went to the stash waits until something can show it", async () => {
  takeNotice()
  older({ [box]: "older words" })
  drafts.set(box, "typed just now")
  await takeOlder()
  expect(takeNotice()).toStartWith("Your older draft is in the stash")
  expect(takeNotice()).toBeNull()
})

test("a stash that is full takes every older line, and loses none", async () => {
  for (let i = 0; i < 20; i++) park(box, { id: `l${i}`, text: `line ${i}`, at: 100 + i })
  disk.held.set("kiwi:stash", JSON.stringify({ [box]: [{ text: "older line", at: 1 }] }))
  await takeOlder()
  expect([stashed().length, stashed().at(-1)]).toEqual([21, "older line"])
})

const full = () => void (disk.state.room = [...disk.held].reduce((sum, [k, v]) => sum + k.length + v.length, 0))
const olderNow = () => JSON.parse(disk.held.get("kiwi:drafts") ?? "null") as unknown

test("a disk with no room for two copies keeps the older one and shows its words, until there is room", async () => {
  older({ [box]: "half a thought" })
  full()
  await takeOlder()
  expect([drafts.get(box), saved(), olderNow()]).toEqual(["half a thought", [], { [box]: "half a thought" }])
  disk.state.room = Infinity
  drafts.flush()
  drafts.set(box, "half a thought, and more")
  drafts.flush()
  expect([saved(), olderNow()]).toEqual([[[box, "half a thought, and more"]], null])
})

test("the same words in the box are no proof of a copy: the older one goes only when they are on the disk", async () => {
  older({ [box]: "half a thought" })
  full()
  drafts.set(box, "half a thought")
  await takeOlder()
  expect(olderNow()).toEqual({ [box]: "half a thought" })
})

test("the same box in both older lists: clearing it reaches both", async () => {
  const both = JSON.stringify({ [box]: "half a thought" })
  disk.held.set("kiwi:drafts", both)
  session.held.set("kiwi:drafts", both)
  full()
  await takeOlder()
  expect([drafts.get(box), disk.held.get("kiwi:drafts"), session.held.get("kiwi:drafts")]).toEqual(["half a thought", both, both])
  drafts.set(box, "")
  expect([disk.held.has("kiwi:drafts"), session.held.has("kiwi:drafts")]).toEqual([false, false])
  await takeOlder()
  expect([drafts.get(box), saved(), stashed()]).toEqual(["", [], []])
})

test("a disk that only pretends to write is no proof: the session copy stays", async () => {
  const copy = JSON.stringify({ [box]: "half a thought", [`${box}7`]: "in a thread" })
  session.held.set("kiwi:drafts", copy)
  drafts.set(`${box}7`, "typed just now")
  const { setItem } = disk
  disk.setItem = () => {}
  await takeOlder()
  disk.setItem = setItem
  expect(session.held.get("kiwi:drafts")).toBe(copy)
})

test("without a disk a stashed line is no proof: the session copy stays", async () => {
  const copy = JSON.stringify({ [box]: "in a busy box" })
  session.held.set("kiwi:drafts", copy)
  drafts.set(box, "typed just now")
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: null })
  await takeOlder()
  expect(stashed()).toEqual(["in a busy box"])
  dropLine(box, linesNow(box)[0]?.id ?? "")
  expect(stashed()).toEqual([])
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: disk })
  expect(session.held.get("kiwi:drafts")).toBe(copy)
})

test("the same line, only in this window, is no proof either", async () => {
  older({ [box]: "came back" })
  drafts.set(box, "typed just now")
  full()
  stashText(box, "came back")
  await takeOlder()
  expect(olderNow()).toEqual({ [box]: "came back" })
  disk.state.room = Infinity
  stashText(box, "later")
  expect([stashed(), olderNow()]).toEqual([["later", "came back"], null])
})

test("words that were cleared, and lines that were dropped, don't come back from an older entry that had to stay", async () => {
  older({ [box]: "half a thought", [`${box}7`]: "in a thread" })
  disk.held.set(
    "kiwi:stash",
    JSON.stringify({
      [box]: [
        { text: "parked", at: 2 },
        { text: "parked before", at: 1 },
      ],
    })
  )
  full()
  await takeOlder()
  expect(stashed()).toEqual(["parked", "parked before"])
  drafts.set(box, "")
  dropLine(box, linesNow(box)[0]?.id ?? "")
  expect([olderNow(), JSON.parse(disk.held.get("kiwi:stash") ?? "null")]).toEqual([{ [`${box}7`]: "in a thread" }, { [box]: [{ text: "parked before", at: 1 }] }])
})

test("a second window that finds nothing older any more shows what the first one took over", async () => {
  older({ [`${box}9`]: "still to come" })
  disk.held.set(`kiwi:draft:${box}`, JSON.stringify({ text: "taken over there", at: 1 }))
  await takeOlder()
  expect(drafts.get(box)).toBe("taken over there")
})
