import { afterAll, afterEach, beforeAll, beforeEach, expect, jest, test } from "bun:test"

import type { SendOptions } from "@kiwi/core/client.ts"
import { b64url } from "@kiwi/core/bytes.ts"
import { agentBlock } from "@kiwi/core/doc/agent.ts"
import { appendToBlock, attachToBlock, blocksOf, rewriteBlock } from "@kiwi/core/doc/blocks.ts"
import { DOC_LEVEL, raiseWriterFloor } from "@kiwi/core/doc/level.ts"
import { heldPipe } from "@kiwi/core/doc/held-pipe.ts"
import { pipeDoc } from "@kiwi/core/doc/pipe.ts"
import type { Message as Wire } from "@kiwi/core/protocol.ts"
import { fold, type Roster } from "@kiwi/core/state.ts"
import { Awareness } from "y-protocols/awareness"
import * as Y from "yjs"
import type { DocEvent, WireError } from "../../../desktop/src/bridge.ts"
import { followLines, OTHERS_FIRST_MS } from "~/chat/doc/follow-lines"
import { linePosted, OWN_LINES_KEY } from "~/chat/doc/own-lines"
import { t } from "~/i18n/i18n"
import { onAnnounce, type ToastAction } from "~/kit/toasts"
import { makeActions } from "~/live/actions"
import { saveChannels, type ChannelView } from "@kiwi/secrets/secrets.ts"
import { publish, type Run } from "~/live/store"
import type { Channel } from "~/model"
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

const roster: Roster = [{ name: "jow", pk: "pk-jow", owner: true, at: 0, active: true, kind: "human", sponsor: { user: "u-jow", name: "Jow" } }]
const actions = makeActions()

const windowWas = Object.getOwnPropertyDescriptor(globalThis, "window")
Object.defineProperty(globalThis, "window", { configurable: true, value: { kiwi: { getSnapshot: () => ({}), saveChannels: async () => {} } } })

afterAll(() => {
  if (windowWas) Object.defineProperty(globalThis, "window", windowWas)
  else Reflect.deleteProperty(globalThis, "window")
})

const list = (codes: string[]): Promise<void> => saveChannels(codes.map((code) => ({ code, label: code, pk: "pk-jow", access: { roomId: "r" } }) as unknown as ChannelView))

let said: { text: string; action: ToastAction | undefined }[]
let sent: SendOptions[]
let stop: () => void
let host: Y.Doc
let over: number
let opens: number
const newBlockWithId = (doc: Y.Doc, id: string, text: string): void => {
  const made = say(doc, text)
  const el = doc
    .getXmlFragment("thread")
    .toArray()
    .find((n): n is Y.XmlElement => n instanceof Y.XmlElement && n.getAttribute("id") === made)
  el?.setAttribute("id", id)
}
let arrive: { whole: () => void; unreadable: () => void }

const flush = async (): Promise<void> => {
  for (let i = 0; i < 50; i++) await Promise.resolve()
}

const texts = (): string[] => blocksOf(host).map((b) => b.text)

beforeAll(async () => {
  await Promise.all([import("~/live/rare"), import("~/live/where-is")])
})

const say = (doc: Y.Doc, text: string): string => {
  const block = agentBlock(doc, "jow", "text")
  block.write(text)
  block.post()
  return block.id
}

const events: Wire[] = []
let head = 100
let messages: Wire[]
let failing: WireError | null
let gate: Y.Doc | null
let lost: object
let isSynced: boolean
let sending: Promise<void>
let hangs: boolean
let unloaded: number

function shown(): void {
  const all = [...messages, ...events].sort((a, b) => a.seq - b.seq)
  const run = {
    code: "c",
    roomId: "r",
    me: "jow",
    isOwner: true,
    synced: isSynced,
    state: {
      ...fold(all, roster, 0),
      docs: new Map([["main", "th1"]]),
      ...lost,
    },
    messages: all.filter((m) => m.seq !== unloaded),
    roster,
    send: async (_body: string, opts: SendOptions) => {
      sent.push(opts)
      const seq = ++head
      await sending
      return seq
    },
    ch: {
      pk: "pk-jow",
      olderRows: () => (hangs ? new Promise(() => {}) : Promise.resolve({ rows: [], done: true })),
      openRows: async (rows: readonly Wire[]) => rows,
      doc: (_thread: string, _th: string, on: (e: DocEvent) => void) => {
        opens++
        if (failing) {
          on({ _tag: "Failed", error: failing })
          return heldPipe().pipe
        }
        const refused = (): void => {
          setTimeout(() => on({ _tag: "Failed", error: { kind: "other", message: "restart", tag: "old-writer" } }), 50)
        }
        const beforeMark = (e: DocEvent): void => on(gate && e._tag === "Update" ? { _tag: "Update", u: b64url(Y.encodeStateAsUpdate(host)) } : e)
        return pipeDoc(gate ?? host, new Awareness(gate ?? host), beforeMark, whole, gate ? { level: DOC_LEVEL, refused } : undefined, { whole, unreadable, patienceMs: 5 })
      },
    },
  } as unknown as Run
  publish({ code: "c", channel: { code: "c", messages: [] } as unknown as Channel, run })
}

const event = (seq: number, ev: object): void => {
  events.push({ v: 1, id: `m${seq}`, seq, from: "jow", pk: "pk-jow", sigOk: true, ts: seq * 1000, kind: "event", body: "", ev } as unknown as Wire)
  shown()
}

let whole: Promise<void>
let unreadable: Promise<void>

const opensAnew = (): void => {
  let toWhole = (): void => {}
  let toUnreadable = (): void => {}
  whole = new Promise<void>((done) => (toWhole = done))
  unreadable = new Promise<void>((done) => (toUnreadable = done))
  arrive = { whole: toWhole, unreadable: toUnreadable }
}

beforeEach(async () => {
  jest.useFakeTimers()
  await list(["c", "other"])
  sending = Promise.resolve()
  said = []
  sent = []
  events.length = 0
  opens = 0
  failing = null
  gate = null
  lost = {}
  isSynced = true
  hangs = false
  unloaded = 0
  disk.clear()
  over = 0
  stop = onAnnounce((text, _tone, action) => {
    said.push({ text, action })
    if (!action?.lasts) return
    const off = action.lasts.until(() => {
      off()
      over++
    })
  })
  host = new Y.Doc()
  const lines = ["old words", "other words"].map((text) => {
    const id = say(host, text)
    linePosted(id, text)
    return id
  })
  opensAnew()
  messages = lines.map((id, i) => ({ v: 1, id: `m${i + 1}`, seq: i + 1, from: "jow", pk: "pk-jow", sigOk: true, ts: 1000, kind: "msg", body: texts()[i], block: { th: "th1", id } }) as Wire)
  shown()
})

afterEach(() => {
  said.at(-1)?.action?.lasts?.closed?.()
  stop()
  publish(null)
  jest.useRealTimers()
})

const passes = async (ms: number): Promise<void> => {
  await flush()
  jest.advanceTimersByTime(ms)
  await flush()
}

const notices = () => said.map((s) => [s.text, s.action?.label])
const again = () => t("live.rare.doc.again")
const notEdited = () => t("live.rare.doc.not.edited")
const notDeleted = () => t("live.rare.doc.not.deleted")

test("an edit whose document isn't here in 15 seconds says so, and Try again writes it without a second message", async () => {
  actions.editMessage("c", 1, "new words")
  await passes(14_000)
  expect(said).toEqual([])
  await passes(2_000)
  expect(notices()).toEqual([[notEdited(), again()]])
  expect(texts()).toEqual(["old words", "other words"])
  arrive.whole()
  said[0]!.action!.run!()
  await passes(100)
  expect(texts()).toEqual(["new words", "other words"])
  expect([said.length, sent.length, opens]).toEqual([1, 1, 2])
})

test("a second try that is late too says so again", async () => {
  actions.editMessage("c", 1, "new words")
  await passes(16_000)
  said[0]!.action!.run!()
  await passes(16_000)
  expect(notices()).toEqual([
    [notEdited(), again()],
    [notEdited(), again()],
  ])
  expect(sent).toHaveLength(1)
})

test("two late changes of a chat share one notice, and Try again does both", async () => {
  host = new Y.Doc()
  const kept = host
  actions.deleteMessage("c", 1)
  await passes(1_000)
  actions.editMessage("c", 2, "new words")
  await passes(20_000)
  expect(notices()).toEqual([
    [notDeleted(), again()],
    [t("live.rare.doc.not.changed", { count: 2 }), again()],
  ])
  expect(new Set(said.map((s) => s.action?.lasts?.key)).size).toBe(1)
  const late = messages.map((m) => m.block!.id)
  for (const [i, id] of late.entries()) {
    newBlockWithId(kept, id, ["old words", "other words"][i]!)
  }
  arrive.whole()
  said[1]!.action!.run!()
  await passes(100)
  expect(texts()).toEqual(["new words"])
  expect([said.length, sent.length]).toEqual([2, 2])
})

test("Try again on two leaves only the one that is still late", async () => {
  const [first] = messages.map((m) => m.block!.id)
  host = new Y.Doc()
  actions.deleteMessage("c", 1)
  actions.deleteMessage("c", 2)
  await passes(16_000)
  newBlockWithId(host, first!, "old words")
  said.at(-1)!.action!.run!()
  await passes(16_000)
  expect(texts()).toEqual([])
  expect(notices().at(-1)).toEqual([notDeleted(), again()])
})

test("a newer change of the same message that lands takes the notice away", async () => {
  actions.editMessage("c", 1, "new words")
  await passes(16_000)
  expect([said.length, over]).toEqual([1, 0])
  arrive.whole()
  actions.editMessage("c", 1, "newest words")
  await passes(100)
  expect(texts()).toEqual(["newest words", "other words"])
  expect([said.length, over]).toEqual([1, 1])
})

test("a newer change that lands while the older one waits leaves no notice behind", async () => {
  actions.editMessage("c", 1, "new words")
  await passes(1_000)
  actions.deleteMessage("c", 1)
  await passes(1_000)
  expect(texts()).toEqual(["other words"])
  await passes(60_000)
  expect(said).toEqual([])
})

test("an edit that waited doesn't write over a newer one from another device", async () => {
  actions.editMessage("c", 1, "mine")
  await passes(1_000)
  event(head + 1, { op: "msg.edit", seq: 1, body: "newer, from the other device" })
  arrive.whole()
  await passes(100)
  expect(texts()).toEqual(["newer, from the other device", "other words"])
})

test("an edit that waited takes the line out when the message was deleted elsewhere", async () => {
  actions.editMessage("c", 1, "mine")
  await passes(1_000)
  event(head + 1, { op: "msg.delete", seq: 1 })
  arrive.whole()
  await passes(100)
  expect(texts()).toEqual(["other words"])
})

test("an edit from before mine doesn't count as newer", async () => {
  event(head, { op: "msg.edit", seq: 1, body: "from before" })
  actions.editMessage("c", 1, "mine")
  arrive.whole()
  await passes(100)
  expect(texts()).toEqual(["mine", "other words"])
})

test("two edits where the second one's document opens first leave the words of the second", async () => {
  actions.editMessage("c", 1, "second words")
  await passes(6)
  actions.editMessage("c", 1, "third words")
  await flush()
  arrive.whole()
  await passes(100)
  expect(texts()).toEqual(["third words", "other words"])
  await passes(60_000)
  expect(said).toEqual([])
})

test("a deletion whose line may be in a part no key opens says so without Try again", async () => {
  host = new Y.Doc()
  arrive.unreadable()
  actions.deleteMessage("c", 1)
  await passes(16_000)
  expect(notices()).toEqual([[notDeleted(), undefined]])
  expect(sent).toHaveLength(1)
})

test("a document closed for good offers no Try again, one that can't be reached does", async () => {
  failing = { kind: "gone", why: "closed" }
  actions.deleteMessage("c", 1)
  await passes(100)
  expect(notices()).toEqual([[notDeleted(), undefined]])
  said[0]!.action!.lasts!.closed!()
  failing = { kind: "unreachable", message: "offline" }
  actions.deleteMessage("c", 2)
  await passes(100)
  expect(notices().at(-1)).toEqual([notDeleted(), again()])
})

test("a notice the person closed isn't counted again", async () => {
  actions.editMessage("c", 1, "new words")
  await passes(16_000)
  said[0]!.action!.lasts!.closed!()
  actions.editMessage("c", 2, "new words")
  await passes(16_000)
  expect(notices().at(-1)).toEqual([notEdited(), again()])
})

test("Try again repeats what it can help, and what it can't help stays in the notice", async () => {
  host = new Y.Doc()
  arrive.unreadable()
  actions.deleteMessage("c", 1)
  await passes(16_000)
  expect(notices()).toEqual([[notDeleted(), undefined]])
  opensAnew()
  host = new Y.Doc()
  newBlockWithId(host, messages[1]!.block!.id, "other words")
  actions.editMessage("c", 2, "new words")
  await passes(16_000)
  const two = [t("live.rare.doc.not.changed", { count: 2 }), again()]
  expect(notices().at(-1)).toEqual(two)
  said.at(-1)!.action!.run!()
  await passes(16_000)
  expect(notices().at(-1)).toEqual(two)
  arrive.whole()
  said.at(-1)!.action!.run!()
  await passes(100)
  expect(texts()).toEqual(["new words"])
  expect(notices().at(-1)).toEqual([notDeleted(), undefined])
  expect([said.length, over]).toEqual([4, 0])
})

test("an older edit that still waits when the newer one has landed doesn't take the line out", async () => {
  const slow = new Y.Doc()
  const landed = host
  host = slow
  actions.editMessage("c", 1, "second words")
  await passes(1_000)
  const slowArrives = arrive
  opensAnew()
  host = landed
  arrive.whole()
  actions.editMessage("c", 1, "third words")
  await passes(100)
  expect(texts()).toEqual(["third words", "other words"])
  Y.applyUpdate(slow, Y.encodeStateAsUpdate(landed))
  slowArrives.whole()
  await passes(100)
  expect(blocksOf(slow).map((b) => b.text)).toEqual(["third words", "other words"])
  await passes(60_000)
  expect(said).toEqual([])
})

test("a change that reaches the document says nothing", async () => {
  arrive.whole()
  actions.deleteMessage("c", 1)
  await passes(100)
  expect(texts()).toEqual(["other words"])
  await passes(60_000)
  expect(said).toEqual([])
})

test.each([
  ["an edit", "new words", () => notEdited()],
  ["a deletion", null, () => notDeleted()],
] as const)("%s refused after it was written says so, without Try again", async (_, text, notice) => {
  gate = new Y.Doc()
  Y.applyUpdate(gate, Y.encodeStateAsUpdate(host))
  raiseWriterFloor(gate, DOC_LEVEL + 1)
  arrive.whole()
  if (text === null) actions.deleteMessage("c", 1)
  else actions.editMessage("c", 1, text)
  await passes(1_000)
  expect(blocksOf(gate).map((b) => b.text)).toEqual(["old words", "other words"])
  expect(notices()).toEqual([[notice(), undefined]])
  await passes(60_000)
  expect(notices()).toHaveLength(1)
})

test("a change that never got to write because a newer Channels writes there offers no Try again", async () => {
  raiseWriterFloor(host, DOC_LEVEL + 1)
  actions.editMessage("c", 1, "new words")
  await passes(16_000)
  expect(notices()).toEqual([[notEdited(), undefined]])
})

const correct = (seq: number, edited: string | null, block = "") => actions.correctLine!("c", seq, edited, { thread: "main", block })

test("a line is corrected only to what its message is known to say", async () => {
  arrive.whole()
  expect(await correct(1, null)).toBe("no-doc")
  expect(await correct(1, "nobody wrote this")).toBe("late")
  expect(await correct(9, null)).toBe("no-doc")
  expect(texts()).toEqual(["old words", "other words"])
  event(101, { op: "msg.edit", seq: 1, body: "new words" })
  expect(await correct(1, null)).toBe("no-doc")
  const edit = correct(1, "new words")
  await passes(100)
  expect(await edit).toBe("done")
  expect(texts()).toEqual(["new words", "other words"])
  event(102, { op: "msg.delete", seq: 2 })
  const gone = correct(2, null)
  await passes(100)
  expect(await gone).toBe("done")
  expect(texts()).toEqual(["new words"])
  expect([said, sent]).toEqual([[], []])
})

test("an edit followed by a newer one while the document opens isn't written", async () => {
  event(101, { op: "msg.edit", seq: 1, body: "second words" })
  const late = correct(1, "second words")
  await passes(1_000)
  event(102, { op: "msg.edit", seq: 1, body: "third words" })
  arrive.whole()
  await passes(16_000)
  expect(await late).toBe("late")
  expect(texts()).toEqual(["old words", "other words"])
  expect(said).toEqual([])
})

test("a line stays as it is when its document isn't known any more", async () => {
  arrive.whole()
  event(101, { op: "msg.edit", seq: 1, body: "new words" })
  messages = messages.map((m) => ({ ...m, block: { th: "th-gone", id: m.block!.id } }))
  shown()
  expect(await correct(1, "new words")).toBe("no-doc")
  expect(texts()).toEqual(["old words", "other words"])
})

test("an edit of a message that belongs to another room isn't written into this document", async () => {
  arrive.whole()
  events.push({
    v: 1,
    id: "room",
    seq: 3,
    from: "jow",
    pk: "pk-jow",
    sigOk: true,
    ts: 3000,
    kind: "event",
    body: "",
    ev: { op: "room.create", id: "few", name: "few", members: [{ name: "jow", pk: "pk-jow" }] },
  } as unknown as Wire)
  messages = messages.map((m) => ({ ...m, seq: m.seq + 3, room: "few" }))
  event(101, { op: "msg.edit", seq: 4, body: "only for the other room" })
  const edit = correct(4, "only for the other room")
  await passes(100)
  expect(await edit).toBe("no-doc")
  expect(texts()).toEqual(["old words", "other words"])
})

test("an edit of a message whose place can't be told isn't written, and isn't asked for again", async () => {
  arrive.whole()
  messages = messages.map((m) => ({ ...m, sigOk: false }))
  lost = { edits: new Map([[1, { body: "new words", at: 101_000, seq: 101 }]]), placeOf: new Map(), threadOf: new Map() }
  shown()
  expect(await correct(1, "new words")).toBe("no-doc")
  expect(texts()).toEqual(["old words", "other words"])
})

test.each([
  ["at its end", (id: string) => appendToBlock(host, id, " and more"), "old words and more"],
  [
    "on a line below",
    (id: string) => {
      const el = host
        .getXmlFragment("thread")
        .toArray()
        .find((n): n is Y.XmlElement => n instanceof Y.XmlElement && n.getAttribute("id") === id)
      const below = new Y.XmlElement("paragraph")
      below.insert(0, [new Y.XmlText("second line")])
      el?.insert(el.length, [below])
    },
    "old words\nsecond line",
  ],
] as const)("a line somebody else wrote in %s is left as it is", async (_, write, now) => {
  arrive.whole()
  event(101, { op: "msg.edit", seq: 1, body: "new words" })
  write(messages[0]!.block!.id)
  const edit = correct(1, "new words")
  await passes(100)
  expect(await edit).toBe("done")
  expect(texts()).toEqual([now, "other words"])
})

test("words somebody adds while the document opens leave the line as it is", async () => {
  event(101, { op: "msg.edit", seq: 1, body: "new words" })
  const edit = correct(1, "new words")
  await passes(1_000)
  appendToBlock(host, messages[0]!.block!.id, " and more")
  arrive.whole()
  await passes(100)
  expect(await edit).toBe("done")
  expect(texts()).toEqual(["old words and more", "other words"])
})

test("a line that holds an earlier edit of its message is corrected, pictures or not", async () => {
  arrive.whole()
  const { id } = messages[0]!.block!
  attachToBlock(host, id, [{ image: { mime: "image/png", name: "a.png", ref: { id: "b", key: "k", size: 1 } } }])
  for (const [seq, body] of [
    [101, "second words"],
    [102, "third words"],
    [103, "fourth words"],
  ] as const) {
    event(seq, { op: "msg.edit", seq: 1, body })
    if (seq === 102) continue
    const edit = correct(1, body)
    await passes(100)
    expect(await edit).toBe("done")
    expect(texts()[0]).toContain(body)
  }
})

test.each([
  ["a newer edit", { op: "msg.edit", seq: 1, body: "third words" }, "third words", ["third words", "other words"]],
  ["a deletion", { op: "msg.delete", seq: 1 }, null, ["other words"]],
] as const)("a chat left in the middle of a correction gets nothing written, and the next opening writes %s", async (_, ev, next, then) => {
  event(101, { op: "msg.edit", seq: 1, body: "second words" })
  const edit = correct(1, "second words")
  await passes(1_000)
  expect(opens).toBe(1)
  publish(null)
  arrive.whole()
  await passes(16_000)
  expect(await edit).toBe("late")
  expect(texts()).toEqual(["old words", "other words"])
  event(102, ev)
  const again = correct(1, next)
  await passes(100)
  expect(await again).toBe("done")
  expect(texts()).toEqual([...then])
})

const editsThatLeave = (): { edit: (seq: number, body: string) => Promise<void>; stop: () => void } => {
  const follower = followLines(host, "jow", correct)
  const edit = async (seq: number, body: string): Promise<void> => {
    events.length = 0
    event(seq, { op: "msg.edit", seq: 1, body })
    follower.take([{ seq: 1, from: "jow", at: 1, text: wrote(body), block: messages[0]!.block!.id, where: { kind: "room", room: "general" }, edited: seq * 1000 }])
    await passes(OTHERS_FIRST_MS + 100)
    await passes(100)
  }
  return { edit, stop: follower.stop }
}

test("a line follows a later edit when the edit it holds has left the loaded messages", async () => {
  arrive.whole()
  const { edit, stop } = editsThatLeave()
  await edit(101, "second words")
  expect(texts()).toEqual(["second words", "other words"])
  await edit(102, "third words")
  stop()
  expect(texts()).toEqual(["third words", "other words"])
})

test("a line that already held an edit's words follows the next edit too, when the first has left the loaded messages", async () => {
  arrive.whole()
  rewriteBlock(host, messages[0]!.block!.id, "second words")
  const { edit, stop } = editsThatLeave()
  await edit(101, "second words")
  expect(texts()).toEqual(["second words", "other words"])
  await edit(102, "third words")
  stop()
  expect(texts()).toEqual(["third words", "other words"])
})

test("an edit that waits when the chat is left writes nothing, and the next opening writes the newest words", async () => {
  actions.editMessage("c", 1, "mine")
  await passes(1_000)
  publish(null)
  arrive.whole()
  await passes(60_000)
  expect(texts()).toEqual(["old words", "other words"])
  expect(said).toEqual([])
  event(head + 1, { op: "msg.edit", seq: 1, body: "newer, from the other device" })
  await passes(100)
  expect(texts()).toEqual(["newer, from the other device", "other words"])
  await passes(60_000)
  expect([said.length, sent.length]).toEqual([0, 1])
})

test("an edit that waits is written once the chat has caught up again, not before", async () => {
  actions.editMessage("c", 1, "mine")
  await passes(1_000)
  publish(null)
  isSynced = false
  shown()
  arrive.whole()
  await passes(20_000)
  expect(texts()).toEqual(["old words", "other words"])
  isSynced = true
  event(head + 1, { op: "msg.edit", seq: 1, body: "newer, from the other device" })
  await passes(100)
  expect(texts()).toEqual(["newer, from the other device", "other words"])
  expect(said).toEqual([])
})

test("an edit that waits in a chat that stays open is written without a connection", async () => {
  actions.editMessage("c", 1, "mine")
  await passes(1_000)
  isSynced = false
  shown()
  arrive.whole()
  await passes(100)
  expect(texts()).toEqual(["mine", "other words"])
})

test("a deletion that waits when the chat is left still goes", async () => {
  const kept = host
  host = new Y.Doc()
  actions.deleteMessage("c", 1)
  await passes(1_000)
  publish(null)
  Y.applyUpdate(host, Y.encodeStateAsUpdate(kept))
  await passes(100)
  expect(texts()).toEqual(["other words"])
  expect(said).toEqual([])
})

test("Try again pressed after the chat is left takes a deleted line out at once, and an edit waits for the next opening", async () => {
  const kept = host
  host = new Y.Doc()
  actions.deleteMessage("c", 1)
  actions.editMessage("c", 2, "mine")
  await passes(16_000)
  expect(said.at(-1)?.action?.label).toBe(again())
  publish(null)
  Y.applyUpdate(host, Y.encodeStateAsUpdate(kept))
  opensAnew()
  arrive.whole()
  said.at(-1)!.action!.run!()
  await passes(20_000)
  expect(texts()).toEqual(["other words"])
  event(head + 1, { op: "msg.edit", seq: 2, body: "newer, from the other device" })
  await passes(100)
  expect(texts()).toEqual(["newer, from the other device"])
})

test("an edit whose document came while the chat was left is written as soon as the chat is back", async () => {
  actions.editMessage("c", 1, "mine")
  await passes(1_000)
  publish(null)
  isSynced = false
  shown()
  arrive.whole()
  await passes(1)
  expect(texts()).toEqual(["old words", "other words"])
  isSynced = true
  shown()
  await passes(100)
  expect(texts()).toEqual(["mine", "other words"])
  expect(said).toEqual([])
})

test("an edit whose document can't be read while the chat is left is tried again when the chat is back, and says nothing", async () => {
  actions.editMessage("c", 1, "mine")
  await passes(1_000)
  publish(null)
  arrive.unreadable()
  await passes(100)
  opensAnew()
  arrive.whole()
  shown()
  await passes(100)
  expect(texts()).toEqual(["mine", "other words"])
  expect(said).toEqual([])
})

const listeners = (): number => {
  let reads = 0
  const run = {
    get synced() {
      reads++
      return false
    },
  }
  publish({ code: "c", channel: {} as unknown as Channel, run: run as unknown as Run })
  publish(null)
  return reads
}

const isPressed = async (): Promise<boolean> => {
  isSynced = false
  shown()
  const end = correct(1, "mine")
  await passes(100)
  const isLate = (await end) === "late"
  publish(null)
  return isLate
}

const listListeners = async (): Promise<number> => {
  let reads = 0
  const seat = {
    get code() {
      reads++
      return "other"
    },
  }
  await saveChannels([seat as unknown as ChannelView])
  await saveChannels([])
  return reads
}

test.each([
  ["waits for the chat to come back", 20_000],
  ["still looks for its document", 1_000],
] as const)("an edit that %s ends when its channel leaves the app's list, and nothing of it stays", async (_, before) => {
  actions.editMessage("c", 1, "mine")
  await passes(500)
  event(head, { op: "msg.edit", seq: 1, body: "mine" })
  publish(null)
  await passes(before)
  await list(["c"])
  await passes(100)
  expect([listeners(), await isPressed()]).toEqual([1, true])
  await list([])
  await passes(20_000)
  expect(said).toEqual([])
  expect([listeners(), await listListeners()]).toEqual([0, 0])
  arrive.whole()
  expect(await isPressed()).toBe(false)
})

test("a deletion still looking for its line says nothing once its channel has left the app's list", async () => {
  host = new Y.Doc()
  actions.deleteMessage("c", 1)
  await passes(1_000)
  publish(null)
  await list([])
  await passes(20_000)
  expect(said).toEqual([])
  expect(await listListeners()).toBe(0)
})

test("an edit whose channel leaves the app's list while it is being sent leaves nothing behind", async () => {
  const held = Promise.withResolvers<void>()
  sending = held.promise
  actions.editMessage("c", 1, "mine")
  await passes(100)
  expect(sent).toHaveLength(1)
  publish(null)
  await list(["other"])
  held.resolve()
  await passes(20_000)
  expect(said).toEqual([])
  expect([listeners(), await listListeners()]).toEqual([0, 0])
  event(head, { op: "msg.edit", seq: 1, body: "mine" })
  arrive.whole()
  expect(await isPressed()).toBe(false)
})

const ownLine = (words: string): string => {
  const id = say(host, words)
  messages.push({ v: 1, id: "m9", seq: 9, from: "jow", pk: "pk-jow", sigOk: true, ts: 9000, kind: "msg", body: words, block: { th: "th1", id } } as Wire)
  return id
}

const fromEarlierWindow = (words: string): string => {
  const id = ownLine(words)
  disk.set(OWN_LINES_KEY, JSON.stringify([{ block: id, seq: 9 }]))
  return id
}

const shutsOut = (): void => {
  gate = new Y.Doc()
  Y.applyUpdate(gate, Y.encodeStateAsUpdate(host))
  raiseWriterFloor(gate, DOC_LEVEL + 1)
}

const shutsOutLater = (): (() => void) => {
  const open = new Y.Doc()
  Y.applyUpdate(open, Y.encodeStateAsUpdate(host))
  gate = open
  return () => raiseWriterFloor(open, DOC_LEVEL + 1)
}

test("after a restart an edit leaves the line as it is", async () => {
  arrive.whole()
  const id = fromEarlierWindow("posted words")
  event(101, { op: "msg.edit", seq: 9, body: "new words" })
  const follower = followLines(host, "jow", correct)
  follower.take([{ seq: 9, from: "jow", at: 1, text: wrote("new words"), block: id, where: { kind: "room", room: "general" }, edited: 101_000 }])
  await passes(OTHERS_FIRST_MS + 100)
  await passes(100)
  follower.stop()
  expect(texts()).toEqual(["old words", "other words", "posted words"])
})

test("a message deleted outside the loaded messages takes its line along, and only its own", async () => {
  arrive.whole()
  const id = fromEarlierWindow("deleted words")
  unloaded = 9
  event(101, { op: "msg.delete", seq: 9 })
  const follower = followLines(host, "jow", correct)
  follower.take([])
  await passes(100)
  expect(texts()).toEqual(["old words", "other words", "deleted words"])
  follower.take([], (seq) => actions.isDeleted!("c", seq))
  await passes(100)
  follower.stop()
  expect(texts()).toEqual(["old words", "other words"])
  expect(blocksOf(host).some((b) => b.id === id)).toBe(false)
})

test("a message that isn't loaded and isn't deleted keeps its line", async () => {
  arrive.whole()
  const id = fromEarlierWindow("kept words")
  unloaded = 9
  shown()
  expect(actions.isDeleted!("c", 9)).toBe(false)
  expect(await correct(9, null, id)).toBe("no-doc")
  expect(texts()).toEqual(["old words", "other words", "kept words"])
})

test.each([
  ["an edit", { op: "msg.edit", seq: 1, body: "new words" }, "new words", () => notEdited()],
  ["a deletion", { op: "msg.delete", seq: 1 }, null, () => notDeleted()],
] as const)("a line's correction to %s that is refused after it was written says so", async (_, ev, words, notice) => {
  shutsOut()
  arrive.whole()
  event(101, ev)
  void correct(1, words)
  await passes(1_000)
  expect(notices()).toEqual([[notice(), undefined]])
  await passes(60_000)
  expect(notices()).toHaveLength(1)
})

test("a deletion goes in time though the correction before it waits for an older message that never comes", async () => {
  arrive.whole()
  const id = ownLine("posted words")
  linePosted(id, "posted words")
  messages = messages.map((m) => ({ ...m, re: [5] }))
  lost = { placeOf: new Map(), threadOf: new Map(), roomOf: new Map() }
  hangs = true
  const line = { seq: 9, from: "jow", at: 1, block: id, where: { kind: "room", room: "general" } } as const
  const follower = followLines(host, "jow", correct)
  event(101, { op: "msg.edit", seq: 9, body: "new words" })
  follower.take([{ ...line, text: wrote("new words"), edited: 101_000 }])
  await passes(OTHERS_FIRST_MS + 100)
  event(102, { op: "msg.delete", seq: 9 })
  follower.take([{ ...line, text: wrote(""), deleted: true }])
  await passes(100)
  expect(texts()).toEqual(["old words", "other words", "posted words"])
  await passes(15_000)
  await passes(100)
  follower.stop()
  expect(texts()).toEqual(["old words", "other words"])
})

test.each([
  ["its place is looked up", 0],
  ["its document opens", 10],
] as const)("an edit's correction that turns into a deletion while %s is told as a deletion", async (_, ms) => {
  const shuts = shutsOutLater()
  event(101, { op: "msg.edit", seq: 1, body: "new words" })
  void correct(1, "new words")
  if (ms) await passes(ms)
  expect(opens).toBe(ms ? 1 : 0)
  shuts()
  event(102, { op: "msg.delete", seq: 1 })
  arrive.whole()
  await passes(1_000)
  expect(notices()).toEqual([[notDeleted(), undefined]])
})

test.each([
  ["refused after it was written", false],
  ["refused at once", true],
] as const)("a deletion %s replaces the notice of the edit refused before it, once", async (_, isKnown) => {
  shutsOut()
  arrive.whole()
  event(101, { op: "msg.edit", seq: 1, body: "new words" })
  void correct(1, "new words")
  await passes(1_000)
  expect(notices()).toEqual([[notEdited(), undefined]])
  if (isKnown) raiseWriterFloor(host, DOC_LEVEL + 1)
  event(102, { op: "msg.delete", seq: 1 })
  void correct(1, null)
  await passes(16_000)
  const both = [
    [notEdited(), undefined],
    [notDeleted(), undefined],
  ]
  expect(notices()).toEqual(both)
  void correct(1, null)
  await passes(16_000)
  expect(notices()).toEqual(both)
})

test("a correction refused at once says nothing of its own", async () => {
  raiseWriterFloor(host, DOC_LEVEL + 1)
  arrive.whole()
  event(101, { op: "msg.delete", seq: 1 })
  const end = correct(1, null)
  await passes(16_000)
  expect(await end).toBe("stuck")
  expect(said).toEqual([])
})

test.each([
  ["isn't loaded", 9],
  ["is loaded", 0],
] as const)("a deleted message that %s keeps its line until its thread is known, and then takes it along", async (_, hidden) => {
  arrive.whole()
  fromEarlierWindow("deleted words")
  unloaded = hidden
  lost = { docs: new Map() }
  event(101, { op: "msg.delete", seq: 9 })
  const follower = followLines(host, "jow", correct)
  follower.take([], (seq) => actions.isDeleted!("c", seq))
  await passes(100)
  expect(texts()).toEqual(["old words", "other words", "deleted words"])
  lost = {}
  shown()
  await passes(OTHERS_FIRST_MS + 100)
  await passes(100)
  follower.stop()
  expect(texts()).toEqual(["old words", "other words"])
})

test.each([
  ["at once", true],
  ["late too", false],
] as const)("an edit's refusal that comes after its message's deletion was refused %s is told as a deletion, once", async (_, isKnown) => {
  shutsOut()
  arrive.whole()
  event(101, { op: "msg.edit", seq: 1, body: "new words" })
  const edit = correct(1, "new words")
  await passes(5)
  expect(await edit).toBe("done")
  expect(notices()).toEqual([])
  if (isKnown) raiseWriterFloor(host, DOC_LEVEL + 1)
  event(102, { op: "msg.delete", seq: 1 })
  const deletion = correct(1, null)
  await passes(5)
  expect(await deletion).toBe(isKnown ? "stuck" : "done")
  expect(notices()).toEqual([])
  await passes(100)
  expect(notices()).toEqual([[notDeleted(), undefined]])
})

test("an edit of mine that is refused after its message was deleted elsewhere is told as a deletion", async () => {
  shutsOut()
  arrive.whole()
  actions.editMessage("c", 1, "new words")
  await passes(5)
  expect(notices()).toEqual([])
  event(head + 1, { op: "msg.delete", seq: 1 })
  await passes(100)
  expect(notices()).toEqual([[notDeleted(), undefined]])
})
