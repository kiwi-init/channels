import { afterEach, beforeAll, beforeEach, expect, jest, test } from "bun:test"

import type { SendOptions } from "@kiwi/core/client.ts"
import { agentBlock } from "@kiwi/core/doc/agent.ts"
import { blocksOf } from "@kiwi/core/doc/blocks.ts"
import { pipeDoc } from "@kiwi/core/doc/pipe.ts"
import type { Message as Wire } from "@kiwi/core/protocol.ts"
import { fold, type Roster } from "@kiwi/core/state.ts"
import { Awareness } from "y-protocols/awareness"
import * as Y from "yjs"
import type { DocEvent } from "../../../desktop/src/bridge.ts"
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
let line: string
let opens: number
let arrive: { whole: () => void; unreadable: () => void }

const flush = async (): Promise<void> => {
  for (let i = 0; i < 50; i++) await Promise.resolve()
}

const texts = (): string[] => blocksOf(host).map((b) => b.text)

beforeAll(async () => {
  await Promise.all([import("~/live/rare"), import("~/live/where-is")])
})

beforeEach(() => {
  jest.useFakeTimers()
  said = []
  sent = []
  opens = 0
  stop = onAnnounce((text, _tone, action) => void said.push({ text, action }))
  host = new Y.Doc()
  const block = agentBlock(host, "jow", "text")
  block.write("old words")
  block.post()
  line = block.id
  let toWhole = (): void => {}
  let toUnreadable = (): void => {}
  const whole = new Promise<void>((done) => (toWhole = done))
  const unreadable = new Promise<void>((done) => (toUnreadable = done))
  arrive = { whole: toWhole, unreadable: toUnreadable }
  const message = { v: 1, id: "m1", seq: 1, from: "jow", pk: "pk-jow", sigOk: true, ts: 1000, kind: "msg", body: "old words", block: { th: "th1", id: line } } as Wire
  const run = {
    code: "c",
    roomId: "r",
    me: "jow",
    isOwner: true,
    state: { ...fold([message], roster, 0), docs: new Map([["main", "th1"]]) },
    messages: [message],
    roster,
    send: async (_body: string, opts: SendOptions) => void sent.push(opts),
    ch: {
      pk: "pk-jow",
      olderRows: async () => ({ rows: [], done: true }),
      openRows: async (rows: readonly Wire[]) => rows,
      doc: (_thread: string, _th: string, on: (e: DocEvent) => void) => {
        opens++
        return pipeDoc(host, new Awareness(host), on, whole, undefined, { whole, unreadable, patienceMs: 5 })
      },
    },
  } as unknown as Run
  publish({ code: "c", channel: { code: "c", messages: [] } as unknown as Channel, run })
})

afterEach(() => {
  stop()
  publish(null)
  jest.useRealTimers()
})

const passes = async (ms: number): Promise<void> => {
  await flush()
  jest.advanceTimersByTime(ms)
  await flush()
}

test("an edit whose document isn't here in 15 seconds says so, and Try again writes it without a second message", async () => {
  actions.editMessage("c", 1, "new words")
  await passes(14_000)
  expect(said).toEqual([])
  await passes(2_000)
  expect(said.map((s) => [s.text, s.action?.label])).toEqual([[t("live.rare.doc.not.edited"), t("live.rare.doc.again")]])
  expect(texts()).toEqual(["old words"])
  arrive.whole()
  said[0]!.action!.run()
  await passes(100)
  expect(texts()).toEqual(["new words"])
  expect([said.length, sent.length, opens]).toEqual([1, 1, 2])
})

test("a second try that is late too says so again", async () => {
  actions.editMessage("c", 1, "new words")
  await passes(16_000)
  said[0]!.action!.run()
  await passes(16_000)
  expect(said.map((s) => s.text)).toEqual([t("live.rare.doc.not.edited"), t("live.rare.doc.not.edited")])
  expect(sent).toHaveLength(1)
})

test("a deletion whose line may be in a part no key opens says so without Try again", async () => {
  host = new Y.Doc()
  arrive.unreadable()
  actions.deleteMessage("c", 1)
  await passes(16_000)
  await passes(16_000)
  expect(said).toEqual([{ text: t("live.rare.doc.not.deleted"), action: undefined }])
  expect(sent).toHaveLength(1)
})

test("a change that reaches the document says nothing", async () => {
  arrive.whole()
  actions.deleteMessage("c", 1)
  await passes(100)
  expect(texts()).toEqual([])
  await passes(60_000)
  expect(said).toEqual([])
})
