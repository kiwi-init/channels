import { afterAll, beforeEach, expect, mock, test } from "bun:test"

const disk = new Map<string, string>()
const files = new Map<string, unknown>()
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
const stores = { files: { put: (v: unknown, k: string) => void files.set(k, v), delete: (k: string) => void files.delete(k) } }
void mock.module("~/chat/kept-db", () => ({
  hasDatabase: () => true,
  everyIn: async () => [...files],
  oneIn: async () => undefined,
  change: async (act: (s: typeof stores) => void) => act(stores),
}))
const { attached, chooseReply, composerKey, drafts, replyIn } = await import("~/chat/drafts")
const { linesNow, park } = await import("~/chat/stash")
const { takeLine } = await import("~/chat/take-line")

afterAll(() => {
  if (was) Object.defineProperty(globalThis, "localStorage", was)
  else Reflect.deleteProperty(globalThis, "localStorage")
})

const picture = { name: "a.png", mime: "image/png", data: "AAAA" }
let box = ""
let boxes = 0
beforeEach(() => {
  isFull = false
  box = composerKey(`c${++boxes}`, { kind: "room", room: "general" })
  park(box, { id: "l", text: "from the stash", at: 1 })
})
const words = () => linesNow(box).map((line) => line.text)
const now = () => [drafts.get(box), words()]
const elsewhere = (text: string) => disk.set(`kiwi:draft:${box}`, JSON.stringify({ text, at: Date.now() + 1000 }))

test("a line goes into an empty box, and out of the stash", async () => {
  expect(await takeLine(box, box, "l")).toBe("taken")
  expect(now()).toEqual(["from the stash", []])
})

test("words in the box and the line change places, and back again", async () => {
  drafts.set(box, "in the box")
  expect(await takeLine(box, box, "l")).toBe("taken")
  expect(now()).toEqual(["from the stash", ["in the box"]])
  expect(await takeLine(box, box, linesNow(box)[0]?.id ?? "")).toBe("taken")
  expect(now()).toEqual(["in the box", ["from the stash"]])
})

test("with a file in the box nothing is taken: the words would go out with a file they don't belong to", async () => {
  attached.set(box, [picture])
  expect(await takeLine(box, box, "l")).toBe("busy")
  expect([now(), attached.get(box)]).toEqual([[undefined, ["from the stash"]], [picture]])
})

test("with a chosen reply nothing is taken: the words would answer a message they weren't written to", async () => {
  drafts.set(box, "my answer")
  chooseReply(box, { kind: "message", to: { seq: 4 }, excerpt: null })
  expect(await takeLine(box, box, "l")).toBe("busy")
  expect([now(), replyIn(box)]).toMatchObject([["my answer", ["from the stash"]], { to: { seq: 4 } }])
})

test("words written in another window stay: this window shows them first and takes nothing", async () => {
  elsewhere("written in the other window")
  expect(await takeLine(box, box, "l")).toBe("changed")
  expect(now()).toEqual(["written in the other window", ["from the stash"]])
  expect(await takeLine(box, box, "l")).toBe("taken")
  expect(now()).toEqual(["from the stash", ["written in the other window"]])
})

test("a file attached in another window counts as well, and shows", async () => {
  await attached.settled()
  files.set(box, { files: [picture], at: Date.now() + 1000 })
  expect(await takeLine(box, box, "l")).toBe("changed")
  expect(attached.get(box)).toEqual([picture])
  expect(await takeLine(box, box, "l")).toBe("busy")
})

test("a line another window took is gone here too, and the box keeps its words", async () => {
  drafts.set(box, "in the box")
  disk.delete(`kiwi:stash:${box}\nl`)
  expect(await takeLine(box, box, "l")).toBe("gone")
  expect(now()).toEqual(["in the box", []])
})

test("on a full disk the box keeps its words", async () => {
  drafts.set(box, "in the box")
  isFull = true
  expect(await takeLine(box, box, "l")).toBe("unsaved")
  expect(now()).toEqual(["in the box", ["from the stash"]])
})

test("with the box empty and the disk full the line is in the box and still in the stash on the disk", async () => {
  isFull = true
  expect(await takeLine(box, box, "l")).toBe("taken")
  expect(now()).toEqual(["from the stash", ["from the stash"]])
})

test("the same id in another chat's stash stays where it is", async () => {
  const other = composerKey(`c${boxes}`, { kind: "dm", with: "owl" })
  park(other, { id: "l", text: "of the other chat", at: 1 })
  expect(await takeLine(box, other, "l")).toBe("taken")
  expect([now(), linesNow(other)]).toEqual([["of the other chat", ["from the stash"]], []])
})
