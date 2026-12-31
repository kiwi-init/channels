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
const { attached, boxWaits, chooseReply, composerKey, drafts, giveBackAs, isBoxEmpty, replyBack, replyIn } = await import("~/chat/drafts")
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

test("words typed here and not saved yet stay in the box, and what the other window saved is not written over by taking", async () => {
  drafts.set(box, "typed here")
  elsewhere("saved there")
  expect(await takeLine(box, box, "l")).toBe("changed")
  expect(now()).toEqual(["typed here", ["from the stash"]])
  expect(disk.get(`kiwi:draft:${box}`)).toContain("saved there")
})

test("words the other window saves while the files are looked up count as well", async () => {
  drafts.set(box, "typed here")
  drafts.flush()
  const taking = takeLine(box, box, "l")
  elsewhere("saved there")
  expect(await taking).toBe("changed")
  expect(now()).toEqual(["saved there", ["from the stash"]])
})

test("words and a file the other window cleared go here too, and aren't stashed again", async () => {
  drafts.set(box, "typed here")
  drafts.flush()
  attached.set(box, [picture])
  await attached.settled()
  disk.delete(`kiwi:draft:${box}`)
  files.delete(box)
  expect(await takeLine(box, box, "l")).toBe("changed")
  expect([drafts.get(box), attached.get(box), words()]).toEqual(["", undefined, ["from the stash"]])
  expect(await takeLine(box, box, "l")).toBe("taken")
  expect(now()).toEqual(["from the stash", []])
})

test("a file that was sent from here is no change of another window", async () => {
  attached.set(box, [picture])
  const lent = attached.lend(box)
  expect(await takeLine(box, box, "l")).toBe("taken")
  attached.sent(lent.key)
  await attached.settled()
  park(box, { id: "m", text: "another", at: 2 })
  expect(await takeLine(box, box, "m")).toBe("taken")
})

test("a saved reply counts, also when the message it answers isn't loaded", async () => {
  giveBackAs({ id: "m", same: "s", replyTo: 7 }, box, "my answer", [])
  expect(await takeLine(box, box, "l")).toBe("busy")
  expect([now(), replyBack(box)]).toEqual([["my answer", ["from the stash"]], 7])
})

test("while a file is read or a message waits to go out, nothing is taken, also when that starts in between", async () => {
  const taking = takeLine(box, box, "l")
  boxWaits(box, true)
  expect([await taking, await isBoxEmpty(box)]).toEqual(["busy", false])
  boxWaits(box, false)
  expect(await takeLine(box, box, "l")).toBe("taken")
})
