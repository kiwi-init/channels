import { describe, expect, test } from "bun:test"
import * as Y from "yjs"
import { Awareness } from "y-protocols/awareness"
import { agentBlock } from "@kiwi/core/doc/agent.ts"
import { blocksOf } from "@kiwi/core/doc/blocks.ts"
import { DOC_LEVEL, raiseWriterFloor } from "@kiwi/core/doc/level.ts"
import { heldPipe } from "@kiwi/core/doc/held-pipe.ts"
import { pipeDoc } from "@kiwi/core/doc/pipe.ts"

import type { DocEvent } from "../../../../desktop/src/bridge.ts"
import { changeBlock } from "~/chat/doc/change-block"
import type { BlockChange } from "~/model"

const QUICK = { wait: 1_000, linger: 0 }

interface Opened {
  thread: string
  th: string
  closed: boolean
}

function relay(doc: Y.Doc, opened: Opened[], fail?: string): (thread: string, th: string, on: (e: DocEvent) => void) => ReturnType<typeof heldPipe>["pipe"] {
  return (thread, th, on) => {
    const seen: Opened = { thread, th, closed: false }
    opened.push(seen)
    const { pipe, attach } = heldPipe()
    void Promise.resolve().then(() => {
      if (fail) return on({ _tag: "Failed", error: { kind: "other", message: fail } })
      on({ _tag: "Open", th })
      const real = pipeDoc(doc, new Awareness(doc), on)
      attach({
        ...real,
        close: () => {
          seen.closed = true
          real.close()
        },
      })
    })
    return pipe
  }
}

function said(doc: Y.Doc, text: string): string {
  const b = agentBlock(doc, "jow", "text")
  b.write(text)
  b.post()
  return b.id
}

const texts = (doc: Y.Doc): string[] => blocksOf(doc).map((b) => b.text)
const settle = () => new Promise((done) => setTimeout(done, 10))

describe("the app's edit and delete reach the message's block in the doc (T1742)", () => {
  test("deleting a message takes its block out of the thread's doc, so a deleted secret isn't readable there", async () => {
    const doc = new Y.Doc()
    said(doc, "on it")
    const secret = said(doc, "the staging password is hunter2")
    const opened: Opened[] = []
    const docs = new Map([["task:7", "th7"]])
    expect(await changeBlock(relay(doc, opened), docs, { th: "th7", id: secret }, () => null, QUICK)).toBe("done")
    expect(texts(doc)).toEqual(["on it"])
    await settle()
    expect(opened).toEqual([{ thread: "task:7", th: "th7", closed: true }])
  })

  test("editing a message rewrites its block's text", async () => {
    const doc = new Y.Doc()
    const id = said(doc, "merged in #12")
    const opened: Opened[] = []
    expect(await changeBlock(relay(doc, opened), new Map([["main", "th1"]]), { th: "th1", id }, () => "merged in #13", QUICK)).toBe("done")
    expect(texts(doc)).toEqual(["merged in #13"])
  })

  test("a block in no known thread, a missing block or a doc that fails to open changes nothing and doesn't throw", async () => {
    const doc = new Y.Doc()
    const id = said(doc, "still here")
    const opened: Opened[] = []
    expect(await changeBlock(relay(doc, opened), new Map(), { th: "th1", id }, () => null, QUICK)).toBe("no-doc")
    expect(opened).toEqual([])
    expect(await changeBlock(relay(doc, opened), new Map([["main", "th1"]]), { th: "th1", id: "nope" }, () => null, { wait: 30, linger: 0 })).toBe("done")
    expect(await changeBlock(relay(doc, opened, "the channel was removed"), new Map([["main", "th1"]]), { th: "th1", id }, () => null, QUICK)).toBe("late")
    expect(texts(doc)).toEqual(["still here"])
  })
})

interface Half {
  open: (thread: string, th: string, on: (e: DocEvent) => void) => ReturnType<typeof heldPipe>["pipe"]
  host: Y.Doc
  arrives: (from: Y.Doc) => void
  whole: () => void
  unreadable: () => void
  opens: number
}

function halfHere(): Half {
  let toWhole = (): void => {}
  let toUnreadable = (): void => {}
  const whole = new Promise<void>((done) => (toWhole = done))
  const unreadable = new Promise<void>((done) => (toUnreadable = done))
  const host = new Y.Doc()
  const half: Half = {
    host,
    opens: 0,
    arrives: (from) => Y.applyUpdate(host, Y.encodeStateAsUpdate(from)),
    whole: () => toWhole(),
    unreadable: () => toUnreadable(),
    open: (_thread, _th, on) => {
      half.opens++
      return pipeDoc(host, new Awareness(host), on, whole, undefined, { whole, unreadable, patienceMs: 5 })
    },
  }
  return half
}

const MAIN = new Map([["main", "th1"]])
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms))

function ending(p: Promise<BlockChange>): { end: BlockChange | null } {
  const seen: { end: BlockChange | null } = { end: null }
  void p.then((end) => (seen.end = end))
  return seen
}

const SHORT = { wait: 40, linger: 0 }

describe("a document that opens before all of it is here (#3789)", () => {
  test("a deletion waits for its line, takes it out when it comes, and doesn't wait for the rest", async () => {
    const elsewhere = new Y.Doc()
    const id = said(elsewhere, "the staging password is hunter2")
    const half = halfHere()
    const seen = ending(changeBlock(half.open, MAIN, { th: "th1", id }, () => null, QUICK))
    await pause(30)
    expect(seen.end).toBeNull()
    half.arrives(elsewhere)
    await pause(10)
    expect(seen.end).toBe("done")
    expect(texts(half.host)).toEqual([])
  })

  test("an edit waits for all of the document, then writes once", async () => {
    const elsewhere = new Y.Doc()
    const id = said(elsewhere, "merged in #12")
    const half = halfHere()
    half.arrives(elsewhere)
    const seen = ending(changeBlock(half.open, MAIN, { th: "th1", id }, () => "merged in #13", QUICK))
    await pause(30)
    expect(seen.end).toBeNull()
    expect(texts(half.host)).toEqual(["merged in #12"])
    half.whole()
    await pause(10)
    expect(seen.end).toBe("done")
    expect(texts(half.host)).toEqual(["merged in #13"])
  })

  test.each([
    ["a deletion", null, []],
    ["an edit", "new words", ["new words"]],
  ] as const)("%s whose rest doesn't come says so, writes nothing when it comes after that, and can be tried again", async (_, text, after) => {
    const elsewhere = new Y.Doc()
    const id = said(elsewhere, "old words")
    const half = halfHere()
    expect(await changeBlock(half.open, MAIN, { th: "th1", id }, () => text, SHORT)).toBe("late")
    half.arrives(elsewhere)
    half.whole()
    await pause(20)
    expect(texts(half.host)).toEqual(["old words"])
    expect(await changeBlock(half.open, MAIN, { th: "th1", id }, () => text, SHORT)).toBe("done")
    expect(texts(half.host)).toEqual([...after])
  })

  test("the words are the ones the message has when they are written, not when the wait began", async () => {
    const elsewhere = new Y.Doc()
    const id = said(elsewhere, "first")
    const half = halfHere()
    let words: string | null = "second"
    const seen = ending(changeBlock(half.open, MAIN, { th: "th1", id }, () => words, QUICK))
    await pause(20)
    words = "third"
    half.arrives(elsewhere)
    half.whole()
    await pause(10)
    expect(seen.end).toBe("done")
    expect(texts(half.host)).toEqual(["third"])
  })

  test("a message deleted while its edit waits loses its line", async () => {
    const elsewhere = new Y.Doc()
    const id = said(elsewhere, "first")
    const half = halfHere()
    let words: string | null = "second"
    const seen = ending(changeBlock(half.open, MAIN, { th: "th1", id }, () => words, QUICK))
    await pause(20)
    words = null
    half.arrives(elsewhere)
    await pause(10)
    expect(seen.end).toBe("done")
    expect(texts(half.host)).toEqual([])
  })
})

describe("a line the sender's computer hasn't handed over yet (#3789)", () => {
  test.each([
    ["a deletion", null, []],
    ["an edit", "new words", ["new words"]],
  ] as const)("%s in a whole document keeps looking and reaches the line when it lands", async (_, text, after) => {
    const elsewhere = new Y.Doc()
    const id = said(elsewhere, "old words")
    const half = halfHere()
    half.whole()
    const seen = ending(changeBlock(half.open, MAIN, { th: "th1", id }, () => text, QUICK))
    await pause(40)
    expect(seen.end).toBeNull()
    half.arrives(elsewhere)
    await pause(10)
    expect(seen.end).toBe("done")
    expect(texts(half.host)).toEqual([...after])
  })

  test.each([
    ["a deletion", null],
    ["an edit", "new words"],
  ] as const)("%s of a line a whole document never gets is done after the wait, and writes nothing", async (_, text) => {
    const half = halfHere()
    said(half.host, "somebody else's")
    half.whole()
    const seen = ending(changeBlock(half.open, MAIN, { th: "th1", id: "gone" }, () => text, SHORT))
    await pause(20)
    expect(seen.end).toBeNull()
    await pause(40)
    expect(seen.end).toBe("done")
    expect(texts(half.host)).toEqual(["somebody else's"])
  })
})

describe("a document with a part no key can open (#3789)", () => {
  test.each([
    ["an edit", "new words", ["new words"]],
    ["a deletion", null, []],
  ] as const)("%s of a line that can be read is written at once", async (_, text, after) => {
    const elsewhere = new Y.Doc()
    const id = said(elsewhere, "old words")
    const half = halfHere()
    half.arrives(elsewhere)
    half.unreadable()
    const seen = ending(changeBlock(half.open, MAIN, { th: "th1", id }, () => text, { wait: 10_000, linger: 0 }))
    await pause(50)
    expect(seen.end).toBe("done")
    expect(texts(half.host)).toEqual([...after])
  })

  test.each([
    ["an edit", "new words"],
    ["a deletion", null],
  ] as const)("%s of a line that isn't in the part that can be read can't be helped by trying again", async (_, text) => {
    const half = halfHere()
    said(half.host, "somebody else's")
    half.unreadable()
    expect(await changeBlock(half.open, MAIN, { th: "th1", id: "hidden" }, () => text, SHORT)).toBe("stuck")
    expect(texts(half.host)).toEqual(["somebody else's"])
  })
})

describe("a document that can't be opened (#3789)", () => {
  test.each([
    ["the channel was closed", { kind: "gone", why: "closed" }, "stuck"],
    ["this seat was removed", { kind: "gone", why: "removed" }, "stuck"],
    ["a newer Channels writes there", { kind: "other", message: "restart", tag: "old-writer" }, "stuck"],
    ["the relay can't be reached", { kind: "unreachable", message: "offline" }, "late"],
  ] as const)("%s", async (_, error, end) => {
    const open = (_thread: string, _th: string, on: (e: DocEvent) => void) => {
      const { pipe } = heldPipe()
      queueMicrotask(() => on({ _tag: "Failed", error }))
      return pipe
    }
    expect(await changeBlock(open, MAIN, { th: "th1", id: "b" }, () => null, QUICK)).toBe(end)
  })
})

describe("a document a newer Channels writes in (#3789)", () => {
  const gated = (doc: Y.Doc, refused: string[], tell: (say: () => void) => void) => (_thread: string, _th: string, on: (e: DocEvent) => void) =>
    pipeDoc(
      doc,
      new Awareness(doc),
      on,
      Promise.resolve(),
      {
        level: DOC_LEVEL,
        refused: () => {
          refused.push("refused")
          tell(() => on({ _tag: "Failed", error: { kind: "other", message: "restart", tag: "old-writer" } }))
        },
      },
      { whole: Promise.resolve(), unreadable: new Promise<void>(() => {}), patienceMs: 5 }
    )

  test.each([
    ["an edit refused while it is written", "new words", (say: () => void) => say()],
    ["a deletion refused while it is written", null, (say: () => void) => say()],
    ["an edit whose refusal comes back later", "new words", (say: () => void) => void setTimeout(say, 5)],
    ["a deletion whose refusal comes back later", null, (say: () => void) => void setTimeout(say, 5)],
  ] as const)("%s says so and can't be helped by trying again", async (_, text, tell) => {
    const doc = new Y.Doc()
    const id = said(doc, "old words")
    raiseWriterFloor(doc, DOC_LEVEL + 1)
    const refused: string[] = []
    expect(await changeBlock(gated(doc, refused, tell), MAIN, { th: "th1", id }, () => text, SHORT)).toBe("stuck")
    expect(refused).toEqual(["refused"])
    expect(texts(doc)).toEqual(["old words"])
  })

  test("a line that isn't in it any more needs no word", async () => {
    const doc = new Y.Doc()
    said(doc, "somebody else's")
    raiseWriterFloor(doc, DOC_LEVEL + 1)
    const refused: string[] = []
    expect(
      await changeBlock(
        gated(doc, refused, (say) => say()),
        MAIN,
        { th: "th1", id: "gone" },
        () => null,
        SHORT
      )
    ).toBe("done")
    expect(refused).toEqual([])
  })
})
