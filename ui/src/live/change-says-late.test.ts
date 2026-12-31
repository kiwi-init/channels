import { afterEach, beforeAll, beforeEach, expect, jest, test } from "bun:test"

import type { SendOptions } from "@kiwi/core/client.ts"
import { agentBlock } from "@kiwi/core/doc/agent.ts"
import { blocksOf } from "@kiwi/core/doc/blocks.ts"
import { heldPipe } from "@kiwi/core/doc/held-pipe.ts"
import { pipeDoc } from "@kiwi/core/doc/pipe.ts"
import type { Message as Wire } from "@kiwi/core/protocol.ts"
import { fold, type Roster } from "@kiwi/core/state.ts"
import { Awareness } from "y-protocols/awareness"
import * as Y from "yjs"
import type { DocEvent, WireError } from "../../../desktop/src/bridge.ts"
import { t } from "~/i18n/i18n"
import { onAnnounce, type ToastAction } from "~/kit/toasts"
import { makeActions } from "~/live/actions"
import { publish, type Run } from "~/live/store"
import type { Channel } from "~/model"

const roster: Roster = [{ name: "jow", pk: "pk-jow", owner: true, at: 0, active: true, kind: "human", sponsor: { user: "u-jow", name: "Jow" } }]
const actions = makeActions()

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

function shown(): void {
  const run = {
    code: "c",
    roomId: "r",
    me: "jow",
    isOwner: true,
    state: { ...fold([...messages, ...events], roster, 0), docs: new Map([["main", "th1"]]) },
    messages,
    roster,
    send: async (_body: string, opts: SendOptions) => {
      sent.push(opts)
      return ++head
    },
    ch: {
      pk: "pk-jow",
      olderRows: async () => ({ rows: [], done: true }),
      openRows: async (rows: readonly Wire[]) => rows,
      doc: (_thread: string, _th: string, on: (e: DocEvent) => void) => {
        opens++
        if (failing) {
          on({ _tag: "Failed", error: failing })
          return heldPipe().pipe
        }
        return pipeDoc(host, new Awareness(host), on, whole, undefined, { whole, unreadable, patienceMs: 5 })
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

beforeEach(() => {
  jest.useFakeTimers()
  said = []
  sent = []
  events.length = 0
  opens = 0
  failing = null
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
  const lines = ["old words", "other words"].map((text) => say(host, text))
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
