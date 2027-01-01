import { afterAll, afterEach, beforeEach, expect, jest, test } from "bun:test"
import * as Y from "yjs"
import { Awareness } from "y-protocols/awareness"
import { appendToBlock, blocksOf, newBlock, markPosted } from "@kiwi/core/doc/blocks.ts"
import { pipeDoc } from "@kiwi/core/doc/pipe.ts"

import type { DocEvent } from "../../../../desktop/src/bridge.ts"
import { changeBlock } from "~/chat/doc/change-block"
import { followLines, OTHERS_FIRST_MS, type CorrectLine, type LineFollower } from "~/chat/doc/follow-lines"
import { LiveDoc } from "~/chat/doc/live"
import { isCorrected, lineNumbered, numberedLines, OWN_LINES_KEY } from "~/chat/doc/own-lines"
import type { Message } from "~/model"
import { wrote } from "~/words"

const disk = new Map<string, string>()
const storageWas = Object.getOwnPropertyDescriptor(globalThis, "localStorage")
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: { getItem: (k: string) => disk.get(k) ?? null, setItem: (k: string, v: string) => void disk.set(k, v) },
})

afterAll(() => {
  if (storageWas) Object.defineProperty(globalThis, "localStorage", storageWas)
  else Reflect.deleteProperty(globalThis, "localStorage")
})

const MAIN = new Map([["main", "th1"]])
const ME = "jow"

const texts = (doc: Y.Doc): string[] => blocksOf(doc).map((b) => b.text)

const flush = async (): Promise<void> => {
  await Array.from({ length: 50 }).reduce<Promise<void>>((before) => before.then(), Promise.resolve())
}

const passes = async (ms: number): Promise<void> => {
  await flush()
  jest.advanceTimersByTime(ms)
  await flush()
}

const opener =
  (host: Y.Doc) =>
  (_thread: string, _th: string, on: (e: DocEvent) => void): ReturnType<typeof pipeDoc> => {
    on({ _tag: "Open", th: "th1" })
    const here = Promise.resolve()
    return pipeDoc(host, new Awareness(host), on, here, undefined, { whole: here, unreadable: new Promise<void>(() => {}), patienceMs: 5 })
  }

interface World {
  mine: Y.Doc
  theirs: Y.Doc
  live: LiveDoc
  block: string
  follower: LineFollower
  asked: [number, string | null][]
  lands: () => void
  message: (change?: Partial<Message>) => void
}

const ends: (() => void)[] = []

async function written(text: string, answers: CorrectLine | null = null): Promise<World> {
  const mine = new Y.Doc()
  const theirs = new Y.Doc()
  const posted: string[] = []
  const live = new LiveDoc(
    (th, on) => opener(mine)("main", th ?? "th1", on),
    "th1",
    () => {},
    {
      me: ME,
      post: (_text, ref) => {
        posted.push(ref.id)
        return Promise.resolve(true)
      },
    }
  )
  await flush()
  live.say(text, null, () => {})
  await flush()
  const block = posted[0]!
  const asked: [number, string | null][] = []
  const correct: CorrectLine = (seq, edited, id, refusedAfter) => {
    asked.push([seq, edited])
    return answers ? answers(seq, edited, id, refusedAfter) : changeBlock(opener(mine), MAIN, { th: "th1", id: block }, () => edited, { wait: 15_000, linger: 5_000 })
  }
  const follower = followLines(live.doc, ME, correct)
  ends.push(
    () => follower.stop(),
    () => live.destroy()
  )
  const message = (change: Partial<Message> = {}): void => follower.take([{ seq: 7, from: ME, at: 1, text: wrote(text), block, where: { kind: "room", room: "general" }, ...change }])
  message()
  const lands = (): void => {
    Y.applyUpdate(theirs, Y.encodeStateAsUpdate(mine))
    Y.applyUpdate(mine, Y.encodeStateAsUpdate(theirs))
    mine.on("update", (u: Uint8Array) => Y.applyUpdate(theirs, u))
    theirs.on("update", (u: Uint8Array) => Y.applyUpdate(mine, u))
  }
  return { mine, theirs, live, block, follower, asked, lands, message }
}

beforeEach(() => {
  disk.clear()
  jest.useFakeTimers()
})

afterEach(() => {
  for (const end of ends.splice(0)) end()
  jest.useRealTimers()
})

test("a message deleted before its line has left this computer never shows its words to others", async () => {
  const w = await written("the staging password is hunter2")
  w.message({ deleted: true, text: wrote("") })
  await passes(100)
  w.lands()
  expect([texts(w.theirs), texts(w.live.doc)]).toEqual([[], []])
  expect(w.asked).toEqual([[7, null]])
})

test("a line that left before the deletion came goes as soon as it comes", async () => {
  const w = await written("old words")
  w.lands()
  expect(texts(w.theirs)).toEqual(["old words"])
  w.message({ deleted: true, text: wrote("") })
  await passes(100)
  expect(texts(w.theirs)).toEqual([])
})

test("after a restart a deleted message still takes its line along, and an edit leaves it", async () => {
  const host = new Y.Doc()
  const ids = ["one", "two"].map((text) => newBlock(host, "text", ME, text).id)
  for (const id of ids) markPosted(host, id)
  const open = opener(host)
  const live = new LiveDoc(
    (th, on) => open("main", th ?? "th1", on),
    "th1",
    () => {}
  )
  const asked: number[] = []
  const follower = followLines(live.doc, ME, (seq) => {
    asked.push(seq)
    return changeBlock(open, MAIN, { th: "th1", id: ids[seq]! }, () => null, { wait: 15_000, linger: 0 })
  })
  ends.push(
    () => follower.stop(),
    () => live.destroy()
  )
  const where = { kind: "room", room: "general" } as const
  follower.take([
    { seq: 0, from: ME, at: 1, text: wrote(""), block: ids[0]!, where, deleted: true },
    { seq: 1, from: ME, at: 1, text: wrote("new two"), block: ids[1]!, where, edited: 9 },
  ])
  await passes(OTHERS_FIRST_MS * 2)
  expect(texts(host)).toEqual(["two"])
  expect(asked).toEqual([0])
})

test.each([
  ["isn't loaded", []],
  ["has no line of its own here", [{ seq: 7, from: ME, at: 1, text: wrote("x"), where: { kind: "room", room: "general" }, deleted: true }]],
] as const)("a line whose message %s stays", async (_, messages) => {
  const w = await written("old words")
  w.follower.take(messages)
  await passes(OTHERS_FIRST_MS * 2)
  expect(texts(w.mine)).toEqual(["old words"])
  expect(w.asked).toEqual([])
})

test("somebody else's deleted message and one still on its way are left alone", async () => {
  const w = await written("old words")
  w.message({ from: "ada", deleted: true })
  await passes(100)
  w.message({ pending: true, deleted: true })
  await passes(OTHERS_FIRST_MS * 2)
  expect(w.asked).toEqual([])
})

test("a channel that can't be read leaves the line, and the next look takes it out", async () => {
  let fails = true
  const host: { world: World | null } = { world: null }
  const w = await written("old words", (_seq, edited) => {
    if (fails) return Promise.reject(new Error("closed"))
    const { mine, block } = host.world!
    return changeBlock(opener(mine), MAIN, { th: "th1", id: block }, () => edited, { wait: 15_000, linger: 0 })
  })
  host.world = w
  w.message({ deleted: true })
  await passes(1_000)
  expect(texts(w.mine)).toEqual(["old words"])
  fails = false
  await passes(OTHERS_FIRST_MS)
  await passes(100)
  expect(texts(w.mine)).toEqual([])
})

test("an edit whose line comes too late for the editor's app is written by this one, once", async () => {
  const w = await written("old words")
  w.message({ edited: 9, text: wrote("new words") })
  await passes(OTHERS_FIRST_MS - 1_000)
  expect([texts(w.mine), w.asked]).toEqual([["old words"], []])
  await passes(2_000)
  w.lands()
  expect(texts(w.theirs)).toEqual(["new words"])
  await passes(OTHERS_FIRST_MS * 2)
  expect(w.asked).toEqual([[7, "new words"]])
})

test("an edit the editor's app writes in time isn't written twice", async () => {
  const w = await written("old words")
  w.message({ edited: 9, text: wrote("new words") })
  const other = changeBlock(opener(w.theirs), MAIN, { th: "th1", id: w.block }, () => "new words")
  await passes(14_000)
  w.lands()
  await passes(100)
  expect(await other).toBe("done")
  await passes(OTHERS_FIRST_MS * 2)
  expect([texts(w.mine), texts(w.theirs)]).toEqual([["new words"], ["new words"]])
  expect(w.asked).toEqual([])
})

test("a second edit before the time is over starts the time again and only its words are written", async () => {
  const w = await written("old words")
  w.message({ edited: 9, text: wrote("second words") })
  await passes(20_000)
  w.message({ edited: 10, text: wrote("third words") })
  await passes(20_000)
  expect(w.asked).toEqual([])
  await passes(6_000)
  expect(texts(w.mine)).toEqual(["third words"])
  expect(w.asked).toEqual([[7, "third words"]])
})

test("a deletion before the time is over takes the line out at once and nothing is written later", async () => {
  const w = await written("old words")
  w.message({ edited: 9, text: wrote("second words") })
  await passes(20_000)
  w.message({ deleted: true, text: wrote("") })
  await passes(100)
  expect(texts(w.mine)).toEqual([])
  await passes(OTHERS_FIRST_MS * 2)
  expect(w.asked).toEqual([[7, null]])
})

test("words somebody adds to the line while it goes don't bring it back", async () => {
  const w = await written("old words")
  Y.applyUpdate(w.theirs, Y.encodeStateAsUpdate(w.mine))
  appendToBlock(w.theirs, w.block, " and more")
  w.message({ deleted: true, text: wrote("") })
  await passes(100)
  w.lands()
  expect([texts(w.mine), texts(w.theirs)]).toEqual([[], []])
})

test("words somebody adds to the line while it is corrected are kept beside the new ones, on both sides the same", async () => {
  const w = await written("old words")
  Y.applyUpdate(w.theirs, Y.encodeStateAsUpdate(w.mine))
  w.message({ edited: 9, text: wrote("new words") })
  await passes(OTHERS_FIRST_MS - 100)
  appendToBlock(w.theirs, w.block, " and more")
  await passes(200)
  w.lands()
  expect(texts(w.mine)).toEqual(["new words and more"])
  expect(texts(w.theirs)).toEqual(["new words and more"])
  await passes(OTHERS_FIRST_MS * 2)
  expect(w.asked).toHaveLength(1)
})

test("a line given back to write again isn't taken away with the message", async () => {
  const w = await written("old words")
  const el = w.live.doc.getXmlFragment("thread").get(0)
  if (el instanceof Y.XmlElement) {
    el.setAttribute("sent", "back")
    el.removeAttribute("posted")
  }
  w.message({ deleted: true, text: wrote("") })
  await passes(OTHERS_FIRST_MS)
  expect(texts(w.mine)).toEqual(["old words"])
  expect(w.asked).toEqual([])
})

test("nothing is written once the chat is left, and opening it again starts the time anew", async () => {
  const w = await written("old words")
  w.message({ edited: 9, text: wrote("new words") })
  w.follower.stop()
  await passes(OTHERS_FIRST_MS * 2)
  expect(texts(w.mine)).toEqual(["old words"])
  const asked: (string | null)[] = []
  const again = followLines(w.live.doc, ME, (_seq, edited) => {
    asked.push(edited)
    return changeBlock(opener(w.mine), MAIN, { th: "th1", id: w.block }, () => edited, { wait: 15_000, linger: 0 })
  })
  ends.push(() => again.stop())
  again.take([{ seq: 7, from: ME, at: 1, text: wrote("new words"), block: w.block, where: { kind: "room", room: "general" }, edited: 9 }])
  await passes(OTHERS_FIRST_MS + 100)
  expect([texts(w.mine), asked]).toEqual([["new words"], ["new words"]])
})

test("a second edit of the same millisecond is written too", async () => {
  const w = await written("old words")
  w.message({ edited: 9, text: wrote("second words") })
  await passes(OTHERS_FIRST_MS + 100)
  expect(texts(w.mine)).toEqual(["second words"])
  w.message({ edited: 9, text: wrote("third words") })
  await passes(OTHERS_FIRST_MS + 100)
  expect(texts(w.mine)).toEqual(["third words"])
  expect(w.asked).toEqual([
    [7, "second words"],
    [7, "third words"],
  ])
})

test("a deletion ends the rest of a late correction and goes at once", async () => {
  const w = await written("old words", (_seq, edited) => Promise.resolve(edited === null ? "done" : "late"))
  w.message({ edited: 9, text: wrote("new words") })
  await passes(OTHERS_FIRST_MS + 100)
  expect(w.asked).toEqual([[7, "new words"]])
  await passes(1_000)
  expect(w.asked).toHaveLength(1)
  w.message({ deleted: true, text: wrote("") })
  await flush()
  expect(w.asked).toEqual([
    [7, "new words"],
    [7, null],
  ])
})

test("a deletion that comes while a correction runs goes right after it", async () => {
  const running = Promise.withResolvers<"late">()
  const w = await written("old words", (_seq, edited) => (edited === null ? Promise.resolve("done") : running.promise))
  w.message({ edited: 9, text: wrote("new words") })
  await passes(OTHERS_FIRST_MS + 100)
  w.message({ deleted: true, text: wrote("") })
  await flush()
  expect(w.asked).toEqual([[7, "new words"]])
  running.resolve("late")
  await flush()
  expect(w.asked).toEqual([
    [7, "new words"],
    [7, null],
  ])
})

test("a correction that stays late is asked for again only after its rest", async () => {
  const w = await written("old words", () => Promise.resolve("late"))
  w.message({ edited: 9, text: wrote("new words") })
  await passes(OTHERS_FIRST_MS + 100)
  appendToBlock(w.mine, w.block, " and more")
  await passes(OTHERS_FIRST_MS - 1_000)
  expect(w.asked).toHaveLength(1)
  await passes(2_000)
  expect(w.asked).toHaveLength(2)
})

test("a correction that ends after the chat is left starts nothing more", async () => {
  const running = Promise.withResolvers<"late">()
  const w = await written("old words", () => running.promise)
  w.message({ edited: 9, text: wrote("new words") })
  await passes(OTHERS_FIRST_MS + 100)
  w.follower.stop()
  const timers = jest.getTimerCount()
  running.resolve("late")
  await flush()
  expect(jest.getTimerCount()).toBe(timers)
  expect(w.asked).toHaveLength(1)
})

const onDisk = (): unknown => JSON.parse(disk.get(OWN_LINES_KEY) ?? "null")

test("writing and editing a line keeps nothing of it for after a restart", async () => {
  const w = await written("the staging password is hunter2")
  w.message({ edited: 9, text: wrote("new words") })
  await passes(OTHERS_FIRST_MS + 100)
  await passes(100)
  expect(disk.size).toBe(0)
})

test("the newest 500 numbers are kept, one for each line", () => {
  for (let i = 0; i < 501; i++) lineNumbered(`many-${i}`, i)
  lineNumbered("many-7", 900)
  const kept = numberedLines()
  expect([kept.length, kept[0], kept.at(-1)]).toEqual([500, { block: "many-1", seq: 1 }, { block: "many-7", seq: 900 }])
  expect(onDisk()).toEqual(kept)
})

test.each([["not json"], ['{"block":"b"}'], ['[{"block":1,"seq":2},null,{"block":"b","seq":"9"}]']])("something else in the kept numbers (%s) counts as nothing", (raw) => {
  disk.set(OWN_LINES_KEY, raw)
  expect(numberedLines()).toEqual([])
  lineNumbered("after", 9)
  expect(onDisk()).toEqual([{ block: "after", seq: 9 }])
})

test("storage that is off keeps no number and breaks nothing", () => {
  const was = Object.getOwnPropertyDescriptor(globalThis, "localStorage")!
  const off = (): never => {
    throw new Error("off")
  }
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: off, setItem: off } })
  lineNumbered("b", 9)
  expect(numberedLines()).toEqual([])
  Object.defineProperty(globalThis, "localStorage", was)
})

test("a deleted message of another channel takes no line out of this document, also when numbers are the same", async () => {
  const docs = ["ours", "theirs"].map((text) => {
    const doc = new Y.Doc()
    const { id } = newBlock(doc, "text", ME, text)
    markPosted(doc, id)
    return { doc, id }
  })
  const [ours, theirs] = [docs[0]!, docs[1]!]
  lineNumbered(ours.id, 5)
  lineNumbered(theirs.id, 7)
  const asked: string[] = []
  const follower = followLines(theirs.doc, ME, (_seq, _edited, block) => {
    asked.push(block)
    return Promise.resolve("no-doc")
  })
  follower.take([], (seq) => seq === 5)
  await passes(OTHERS_FIRST_MS + 100)
  appendToBlock(theirs.doc, theirs.id, " and more")
  await passes(100)
  follower.stop()
  expect(asked).toEqual([])
  expect([texts(ours.doc), texts(theirs.doc)]).toEqual([["ours"], ["theirs and more"]])
})

test("two windows that take a deleted message's line away at once leave it gone in both", async () => {
  const first = new Y.Doc()
  const { id } = newBlock(first, "text", ME, "deleted words")
  markPosted(first, id)
  newBlock(first, "text", "ana", "her words")
  const second = new Y.Doc()
  Y.applyUpdate(second, Y.encodeStateAsUpdate(first))
  lineNumbered(id, 7)
  const ran: string[] = []
  const followers = [first, second].map((doc) =>
    followLines(doc, ME, (_seq, edited, block) => {
      ran.push(block)
      return changeBlock(opener(doc), MAIN, { th: "th1", id: block }, () => edited)
    })
  )
  for (const f of followers) f.take([], (seq) => seq === 7)
  await passes(100)
  expect(ran).toEqual([id, id])
  const [a, b] = [Y.encodeStateAsUpdate(first), Y.encodeStateAsUpdate(second)]
  Y.applyUpdate(first, b)
  Y.applyUpdate(second, a)
  await passes(OTHERS_FIRST_MS + 100)
  for (const f of followers) f.stop()
  expect([texts(first), texts(second)]).toEqual([["her words"], ["her words"]])
  expect(ran).toHaveLength(2)
})

test.each([
  ["before the correction ended", "done", true, false],
  ["after the correction ended", "done", false, false],
  ["at once", "stuck", null, false],
  ["never", "done", null, true],
] as const)("an edit that is refused %s: the line counts as corrected only if it got the words", async (_, end, isEarly, counts) => {
  let refuse = (): void => {}
  const w = await written("old words", (_seq, _edited, _block, refusedAfter) => {
    if (isEarly) refusedAfter()
    refuse = refusedAfter
    return Promise.resolve(end)
  })
  w.message({ edited: 9, text: wrote("new words") })
  await passes(OTHERS_FIRST_MS + 100)
  await passes(100)
  if (isEarly === false) refuse()
  expect(w.asked).toEqual([[7, "new words"]])
  expect(isCorrected(w.block, { at: 9, text: "new words" })).toBe(counts)
  await passes(2 * OTHERS_FIRST_MS)
  expect(w.asked).toHaveLength(1)
})
