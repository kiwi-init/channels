import { afterAll, beforeAll, describe, expect, test } from "bun:test"

import * as Y from "yjs"
import { Awareness } from "y-protocols/awareness"
import { agentBlock } from "@kiwi/core/doc/agent.ts"
import { blocksOf } from "@kiwi/core/doc/blocks.ts"
import { heldPipe } from "@kiwi/core/doc/held-pipe.ts"
import { pipeDoc } from "@kiwi/core/doc/pipe.ts"
import type { Event, Message as Wire } from "@kiwi/core/protocol.ts"
import { fold, type FoldBase, type Roster } from "@kiwi/core/state.ts"
import { surelyIn } from "@kiwi/core/state/places.ts"
import { saveChannels, type ChannelView } from "@kiwi/secrets/secrets.ts"
import { letSay, sayerFor } from "~/chat/doc/sayer"
import type { DocEvent } from "../../../desktop/src/bridge.ts"
import { inDoc } from "~/live/channel"
import { messagesOf, type Pending } from "~/live/map"
import { change } from "~/live/rare"
import { publish, type Run } from "~/live/store"

const roster: Roster = [
  { name: "jow", pk: "pk-jow", owner: true, at: 0, active: true, kind: "human", display: "Jow" },
  { name: "dev", pk: "pk-dev", owner: false, at: 0, active: true, kind: "agent", runs: { harness: "claude" } },
  { name: "maya", pk: "pk-maya", owner: false, at: 0, active: true, kind: "human", display: "Maya" },
]

const msg = (seq: number, from: string, body: string, more: Partial<Wire> = {}): Wire =>
  ({ v: 1, id: `m${seq}`, seq, from, pk: `pk-${from}`, sigOk: true, kind: "msg", body, ts: seq * 1000, ...more }) as Wire
const ev = (seq: number, from: string, e: Event): Wire => ({ v: 1, id: `e${seq}`, seq, from, pk: `pk-${from}`, sigOk: true, kind: "event", body: "", ev: e, ts: seq * 1000 }) as Wire
const pictures = { get: () => ({ spot: "", alt: "", state: "waiting" as const }) }

const HUT = "hut00001"
const where = { kind: "task", task: 2 } as const
const log = [
  ev(1, "jow", {
    op: "room.create",
    id: HUT,
    name: "hut",
    members: [
      { name: "jow", pk: "pk-jow" },
      { name: "dev", pk: "pk-dev" },
    ],
  }),
  ev(2, "jow", { op: "task.add", title: "paint the fence" }),
  msg(3, "dev", "which colour?", { re: [2] }),
  msg(4, "dev", "only between us", { re: [2], room: HUT }),
]
const state = { ...fold(log, roster, 0), docs: new Map([["task:2", "t".repeat(22)]]) }
const here = { state, me: "jow", messages: log, savedPlaces: undefined }

describe("a message for a room with its own members stays out of its task's shared doc", () => {
  test("the task's thread shows both, and marks the one from the room", () => {
    const shown = messagesOf(state, log, "jow", new Map(), pictures, []).filter((m) => !m.system)
    expect(shown.map((m) => [m.seq, m.where, m.apart])).toEqual([
      [3, where, undefined],
      [4, where, true],
    ])
  })

  test("a reply on its way is marked like the message it answers, and one whose message isn't here yet is marked too", () => {
    const row = (key: number, more: Partial<Pending>): Pending => ({ key, id: `p${key}`, text: "ok", at: 9000, where, ...more })
    const rows = [row(1, { replyTo: 3 }), row(2, { replyTo: 4 }), row(3, { replyId: "x", replyFrom: "dev" }), row(4, {})]
    const shown = messagesOf(state, log, "jow", new Map(), pictures, rows).filter((m) => m.seq < 0)
    expect(shown.map((m) => [m.seq, m.apart])).toEqual([
      [-1, undefined],
      [-2, true],
      [-3, true],
      [-4, undefined],
    ])
  })

  test("the message box writes into the open doc, but not a reply to a message from the room", () => {
    const [open, room] = messagesOf(state, log, "jow", new Map(), pictures, []).filter((m) => !m.system)
    const say = () => true
    const off = letSay("c\ntask:2", say, () => true)
    expect([null, open!, room!].map((answered) => sayerFor("c", "task:2", answered))).toEqual([say, say, null])
    expect(sayerFor("c", "task:2", "unseen")).toBeNull()
    expect(sayerFor("c", null, null)).toBeNull()
    off()
  })

  test("a reply to it carries no line of the task's doc", () => {
    const block = { th: "", id: "b1" }
    expect(inDoc(here, where, { replyTo: 3, block }).block).toEqual({ th: "t".repeat(22), id: "b1" })
    expect(inDoc(here, where, { replyTo: 4, block }).block).toBeUndefined()
    expect(inDoc(here, where, { replyTo: 4, block: { th: "t".repeat(22), id: "b1" } }).block).toBeUndefined()
  })
})

describe("an old answer that names only its task and what it answers keeps the room it landed in", () => {
  const B = 5
  const early = [...log, msg(B, "jow", "between us too", { re: [4], task: 2 })]
  const late = Array.from({ length: 5_010 }, (_, i) => msg(100 + i, "maya", "hello"))
  const kept: { base?: FoldBase } = {}
  fold([...early, ...late], roster, 0, null, null, null, (base) => void (kept.base = base))
  const docs = new Map([["task:2", "t".repeat(22)]])
  const packed = { ...fold([], roster, 0, null, null, kept.base), docs }
  const savedPlaces = kept.base?.olderPlaces
  const messages = [...early, ...late.slice(-3)]
  const block = { th: "", id: "b1" }
  const rows = (saved: unknown) => new Map(messagesOf(packed, messages, "jow", new Map(), pictures, [], undefined, saved).map((m) => [m.seq, m]))

  test("the base is really packed: the state alone no longer knows the answer", () => {
    expect([packed.placeOf.has(B), packed.roomOf.has(B)]).toEqual([false, false])
    expect(savedPlaces).toBeDefined()
    expect(
      surelyIn(
        packed,
        savedPlaces,
        early.find((m) => m.seq === B)!
      )
    ).toBe(HUT)
  })

  test("the message box keeps an answer to it out of the document, and the send names no line of it", () => {
    const shown = rows(savedPlaces)
    expect(shown.get(B)).toMatchObject({ where, apart: true })
    const off = letSay(
      "c\ntask:2",
      () => true,
      () => true
    )
    expect(sayerFor("c", "task:2", shown.get(B)!)).toBeNull()
    expect(sayerFor("c", "task:2", shown.get(3)!)).not.toBeNull()
    off()
    const run = { state: packed, me: "jow", messages, savedPlaces }
    expect(inDoc(run, where, { replyTo: B, block }).block).toBeUndefined()
    expect(inDoc(run, where, { replyTo: 3, block }).block).toEqual({ th: "t".repeat(22), id: "b1" })
  })

  test("without the saved places its room can't be known, and the document gets nothing", () => {
    expect(rows(undefined).get(B)).toMatchObject({ apart: true })
    expect(inDoc({ state: packed, me: "jow", messages, savedPlaces: undefined }, where, { replyTo: B, block }).block).toBeUndefined()
  })
})

describe("an edit in the app writes into a document only what its own readers may read", () => {
  const PAIR = "pair0001"
  const both = [
    { name: "jow", pk: "pk-jow" },
    { name: "maya", pk: "pk-maya" },
  ]
  const th = "d".repeat(22)
  const windowWas = Object.getOwnPropertyDescriptor(globalThis, "window")

  beforeAll(async () => {
    Object.defineProperty(globalThis, "window", { configurable: true, value: { kiwi: { getSnapshot: () => ({}), saveChannels: async () => {} } } })
    await saveChannels([{ code: "c", label: "c", pk: "pk-jow", access: { roomId: "r" } } as unknown as ChannelView])
  })

  afterAll(async () => {
    await saveChannels([])
    if (windowWas) Object.defineProperty(globalThis, "window", windowWas)
    else Reflect.deleteProperty(globalThis, "window")
  })

  async function edited(thread: string, room: string | undefined, re?: number, then: Partial<Pick<Run, "savedPlaces">> & { state?: ReturnType<typeof fold> } = {}): Promise<string[]> {
    const doc = new Y.Doc()
    const line = agentBlock(doc, "jow", "text")
    line.write("before")
    line.post()
    const said = msg(5, "jow", "before", { ...(room ? { room } : {}), ...(re ? { re: [re] } : {}), block: { th, id: line.id } })
    const messages = [...log.slice(0, 2), ev(3, "jow", { op: "room.create", id: PAIR, name: "", members: both, dm: true }), said]
    const run = {
      code: "c",
      me: "jow",
      messages,
      savedPlaces: then.savedPlaces,
      state: { ...(then.state ?? fold(messages, roster, 0)), docs: new Map([[thread, th]]) },
      send: () => Promise.resolve(6),
      ch: {
        doc: (_thread: string, _th: string, on: (e: DocEvent) => void) => {
          const { pipe, attach } = heldPipe()
          queueMicrotask(() => {
            on({ _tag: "Open", th })
            attach(pipeDoc(doc, new Awareness(doc), on))
          })
          return pipe
        },
      },
    } as unknown as Run
    publish({ code: "c", channel: { code: "c" } as never, run })
    expect(run.state.rejected.size).toBe(0)
    await change("c", 5, "after")
    return blocksOf(doc).map((b) => b.text)
  }

  test("a conversation between two and a room keep the line in their own document, and so does a task whose message everyone is sent", async () => {
    expect(await edited("dm:jow~maya", PAIR)).toEqual(["after"])
    expect(await edited(`room:${HUT}`, HUT)).toEqual(["after"])
    expect(await edited("task:2", undefined, 2)).toEqual(["after"])
  })

  test("an old message whose room only the saved places know loses its line in the task's document too", async () => {
    const answer = msg(5, "jow", "before", { re: [4], task: 2 })
    const other = Array.from({ length: 5_010 }, (_, i) => msg(100 + i, "maya", "hello"))
    const kept: { base?: FoldBase } = {}
    fold([...log, answer, ...other], roster, 0, null, null, null, (base) => void (kept.base = base))
    const state = fold([], roster, 0, null, null, kept.base)
    expect(state.roomOf.has(5)).toBe(false)
    expect(await edited("task:2", undefined, 4, { state, savedPlaces: kept.base?.olderPlaces })).toEqual([])
  })

  test("a room's or a conversation's message that already has a line in another document loses it", async () => {
    expect(await edited("task:2", HUT, 2)).toEqual([])
    expect(await edited("main", PAIR)).toEqual([])
  })
})
