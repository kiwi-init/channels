import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import { Channel, type SendOptions } from "@kiwi/core/client.ts"
import { newChannelKey } from "@kiwi/core/crypto.ts"
import { generateIdentity } from "@kiwi/core/identity.ts"
import type { Message as Wire } from "@kiwi/core/protocol.ts"
import { Rejected } from "@kiwi/core/refusals.ts"
import { sendsInTurn } from "@kiwi/app/send-order.ts"
import { fold, type ChannelState, type Roster } from "@kiwi/core/state.ts"
import { onGiveBack } from "~/chat/doc/give-back"
import { composerKey, drafts } from "~/chat/drafts"
import { dmsOnce } from "~/live/dm"
import { onAnnounce } from "~/kit/toasts"
import { postFromHome } from "~/live/home"
import type { Pending } from "~/live/map"
import { refusal } from "~/live/refused"
import { changeUnsent, resendDue, resendOf, retryIn, unsentIn } from "~/live/unsent"
import type { SendExtras, Where } from "~/model"

const roster: Roster = [
  { name: "jow", pk: "pk-jow", owner: true, at: 0, active: true, kind: "human" },
  { name: "ana", pk: "pk-ana", owner: false, at: 0, active: true, kind: "human", xpk: "x-ana" },
]
const wire = (seq: number, from: string): Wire => ({ v: 1, id: `m${seq}`, seq, from, pk: `pk-${from}`, sigOk: true, ts: seq * 1000, kind: "msg", body: "" }) as Wire
const messages = [wire(1, "jow"), wire(2, "ana")]
const folded = fold(messages, roster, 0)
const own = { id: "d1", name: "d1", createdBy: "jow", at: 0, dm: true, members: roster.map(({ name, pk }) => ({ name, pk })) }
const state = { ...folded, rooms: new Map([...folded.rooms, ["d1", own]]), roomOf: new Map([...folded.roomOf, [2, "d1"]]) } as unknown as ChannelState

const picture = { name: "plan.png", mime: "image/png", ref: { id: "i1", key: "k1", size: 3 } }
const note = { name: "note.txt", mime: "text/plain", size: 6, pieces: [{ id: "f1", key: "k2", size: 6 }] }
const line = { id: "send-1", replyTo: 2, block: { th: "th", id: "b1" }, media: { imgs: [picture], files: [note] } } as unknown as SendExtras
const direct: Where = { kind: "dm", with: "ana" }
const box = composerKey("c", direct, undefined)

let sent: SendOptions[]
let said: string[]
let stop: () => void

interface Start {
  state?: ChannelState
  settled?: boolean
  makeDm?: () => Promise<string>
  where?: Where
  send?: (text: string, o: SendOptions) => Promise<number>
  people?: readonly unknown[]
  roster?: Roster
}

function post(fail: Error | null, opts: SendExtras = line, start: Start = {}): Promise<number> {
  const send = async (_: string, o: SendOptions) => {
    sent.push(o)
    if (fail) throw fail
    return 9
  }
  const from = {
    ch: { makeDm: start.makeDm, olderRows: async () => ({ rows: [], done: true }), openRows: async () => [] },
    code: "c",
    dmOnce: dmsOnce(),
    inTurn: sendsInTurn(),
    me: "jow",
    messages,
    roomId: "r",
    roster: start.roster ?? (start.settled === false ? [] : roster),
    people: start.people ?? (start.settled === false ? [] : [{ name: "ana", kind: "human" }]),
    settled: start.settled ?? true,
    state: start.state ?? state,
    title: "Team",
    send: start.send ?? send,
  }
  return postFromHome(from as unknown as Parameters<typeof postFromHome>[0], start.where ?? direct, "the plan", opts)
}

beforeEach(() => {
  sent = []
  said = []
  stop = onAnnounce((text) => void said.push(text))
})

afterEach(() => {
  stop()
  changeUnsent("r", () => [])
  drafts.delete(box)
})

test("a line that goes out after its channel was closed keeps its reference, its place in the doc and its files", async () => {
  expect(await post(null)).toBe(9)
  expect(sent).toEqual([{ kind: "msg", room: "d1", id: "send-1", cid: "send-1", re: [2], block: { th: "th", id: "b1" }, imgs: [picture], files: [note] }] as unknown as SendOptions[])
})

test("when the connection fails, Retry has all of it", async () => {
  await expect(post(new Error("offline"))).rejects.toThrow("offline")
  const waits = unsentIn("r")
  expect(waits).toMatchObject([{ text: "the plan", where: direct, failed: "offline" }])
  expect(resendOf(waits[0]!)).toMatchObject(line)
})

test("a refused line goes back to its doc, so the message box doesn't get the words too", async () => {
  await expect(post(new Rejected("no"))).rejects.toThrow("no")
  expect(drafts.get(box)).toBeUndefined()
  expect(said).toEqual(["Team: no"])
  expect(unsentIn("r")).toEqual([])
})

test("a refused line of a doc that is closed by then is listed with the reason, its files and its reply, and doesn't go out by itself", async () => {
  await expect(post(new Rejected("no"), { ...line, docLine: true })).rejects.toThrow("no")
  const waits = unsentIn("r")
  expect(waits).toMatchObject([{ text: "the plan", where: direct, failed: "no", held: true }])
  expect(resendOf(waits[0]!)).toMatchObject({ ...line, dm: { kind: "room", room: "d1" } })
  expect(drafts.get(box)).toBeUndefined()
})

test("a retried line that is refused, with its doc closed, keeps the private room it went to", async () => {
  changeUnsent("r", () => [{ key: 1, where: direct, text: "the plan", at: Date.now(), failed: "offline", ...line } as Pending])
  const again = (_: Where, _text: string, extras: SendExtras) => post(new Rejected("no"), extras)
  await expect(retryIn("r", 1, again, () => false)).rejects.toThrow("no")
  expect(resendOf(unsentIn("r")[0]!)).toMatchObject({ ...line, dm: { kind: "room", room: "d1" } })
})

test("a refused line of a doc that is open goes back there and isn't listed", async () => {
  const taken: string[] = []
  const off = onGiveBack((block) => taken.push(block) > 0)
  await expect(post(new Rejected("no"), { ...line, docLine: true })).rejects.toThrow("no")
  off()
  expect(taken).toEqual(["b1"])
  expect(unsentIn("r")).toEqual([])
})

test("a refused message from the message box takes its pictures along, and its words go back there", async () => {
  const images = [{ name: "plan.png", mime: "image/png", data: "AAAA" }] as unknown as NonNullable<SendExtras["images"]>
  await expect(post(new Rejected("no"), { images })).rejects.toThrow("no")
  expect(sent[0]?.imgs).toEqual(images)
  expect(drafts.get(box)).toBe("the plan")
})

describe("a private message waits until its room is there", () => {
  const alone = folded
  const words: SendExtras = { id: "send-2" }

  test("while Home still loads", async () => {
    await expect(post(null, words, { state: alone, settled: false })).rejects.toThrow("isn't there yet")
    expect(sent).toEqual([])
    expect(unsentIn("r")).toMatchObject([{ id: "send-2", where: direct, text: "the plan" }])
    expect(unsentIn("r")[0]?.held).toBeUndefined()
  })

  test("when the room can't be made", async () => {
    await expect(post(null, words, { state: alone, makeDm: () => Promise.reject(new Rejected("no")) })).rejects.toThrow("isn't there yet")
    expect(sent).toEqual([])
    expect(unsentIn("r")).toMatchObject([{ id: "send-2", where: direct }])
  })

  test("and goes to the room that was made", async () => {
    expect(await post(null, words, { state: alone, makeDm: () => Promise.resolve("d2") })).toBe(9)
    expect(sent.map((o) => o.room)).toEqual(["d2"])
  })

  test("a failed one keeps the room it was written for, also when that room isn't loaded later", async () => {
    await expect(post(new Error("offline"), words)).rejects.toThrow("offline")
    const marked = unsentIn("r")[0]!
    expect(marked.dm).toEqual({ kind: "room", room: "d1" })
    changeUnsent("r", () => [])
    sent = []
    await post(null, resendOf(marked), { state: alone, settled: false })
    expect(sent.map((o) => [o.room, o.to, o.dm])).toEqual([["d1", undefined, undefined]])
  })

  test("a line whose private room exists goes there, also when the other person has left", async () => {
    const gone = { people: [], roster: [roster[0]!] }
    expect(await post(null, { ...words, retry: true }, gone)).toBe(9)
    expect(await post(null, { ...words, retry: true, dm: { kind: "room", room: "d1" } }, gone)).toBe(9)
    expect(sent.map((o) => [o.room, o.to, o.dm])).toEqual([
      ["d1", undefined, undefined],
      ["d1", undefined, undefined],
    ])
  })

  test("a room that was just made is kept on the line before the line goes out", async () => {
    const onTheWay: unknown[] = []
    const send = () => {
      onTheWay.push(unsentIn("r")[0]?.dm)
      return Promise.reject(new Error("offline"))
    }
    await expect(post(null, words, { state: alone, makeDm: () => Promise.resolve("d2"), send })).rejects.toThrow("offline")
    expect(onTheWay).toEqual([{ kind: "room", room: "d2" }])
    expect(resendOf(unsentIn("r")[0]!).dm).toEqual({ kind: "room", room: "d2" })
  })

  test("a room the app doesn't know yet is no refusal: the line stays with its id and its room", async () => {
    const ch = new Channel({ roomId: "ROOM", epoch: 0, keys: { "0": newChannelKey() } } as never, "http://127.0.0.1:1", await generateIdentity("jow"))
    const send = (text: string, o: SendOptions) => ch.send(text, o)
    const dm = { kind: "room", room: "d9" } as const
    const failed = await post(null, { id: "send-0000-0000-0002", dm }, { state: alone, settled: false, send }).catch((e: unknown) => e)
    expect(refusal(failed)).toBeNull()
    expect(String(failed)).toContain("doesn't know a room d9")
    expect(unsentIn("r")).toMatchObject([{ id: "send-0000-0000-0002", dm, failed: expect.stringContaining("doesn't know a room d9") }])
    expect(unsentIn("r")[0]?.held).toBeUndefined()
    expect(drafts.get(box)).toBeUndefined()
  })

  test("an answer to a message that isn't loaded yet stays listed with its room", async () => {
    const dm = { kind: "room", room: "d9" } as const
    await expect(post(null, { ...words, dm, replyTo: 900 }, { state: alone, settled: false })).rejects.toThrow()
    expect(sent).toEqual([])
    expect(unsentIn("r")).toMatchObject([{ id: "send-2", dm, replyTo: 900 }])
    expect(drafts.get(box)).toBeUndefined()
  })

  test("no retry sends a line open to the channel without its mark, or once the person has left", async () => {
    const plain: Pending = { key: 1, where: direct, text: "the plan", at: Date.now(), failed: "offline" }
    const withId = { ...plain, id: "send-2" }
    const left: Start = { state: alone, people: [] }
    const olderApp: Start = { state: alone, roster: [{ ...roster[1]!, xpk: undefined }] as unknown as Roster }
    const cases: [Pending, Start][] = [
      [withId, left],
      [plain, left],
      [withId, olderApp],
      [plain, olderApp],
      [withId, { state: alone, makeDm: () => Promise.reject(new Error("no such call: makeDm")) }],
      [{ ...withId, dm: { kind: "open" } }, left],
      [
        { ...withId, dm: { kind: "open" } },
        { state: alone, settled: false },
      ],
    ]
    for (const [older, start] of cases) {
      const again = (where: Where, _text: string, extras: SendExtras) => post(null, extras, { ...start, where })
      changeUnsent("r", () => [older])
      await expect(retryIn("r", 1, again, () => false)).rejects.toThrow()
      expect(unsentIn("r")).toMatchObject([{ where: direct, text: "the plan", failed: expect.any(String) }])
      changeUnsent("r", () => [older])
      await resendDue("r", Date.now(), (key) => retryIn("r", key, again, () => false))
      expect(unsentIn("r")).toMatchObject([{ where: direct, text: "the plan", failed: expect.any(String) }])
    }
    expect(sent).toEqual([])
  })

  test("a line of an older version without an id gets one at its first retry and keeps it", async () => {
    changeUnsent("r", () => [{ key: 1, where: direct, text: "the plan", at: Date.now(), failed: "offline", dm: { kind: "room", room: "d1" } }])
    const again = (_: Where, _text: string, extras: SendExtras) => post(new Error("offline"), extras)
    await resendDue("r", Date.now(), (key) => retryIn("r", key, again, () => false))
    const id = unsentIn("r")[0]?.id
    expect(id).toBeString()
    await expect(retryIn("r", unsentIn("r")[0]!.key, again, () => false)).rejects.toThrow("offline")
    expect(unsentIn("r").map((p) => p.id)).toEqual([id])
    expect(sent.map((o) => o.cid)).toEqual([id, id])
  })

  test("what the app showed when it was written stays: open to the channel for an older app, and for an agent", async () => {
    const old = { state: alone, roster: [{ ...roster[1]!, xpk: undefined }] as unknown as Roster }
    await expect(post(new Error("offline"), {}, old)).rejects.toThrow("offline")
    const waits = unsentIn("r")[0]!
    expect(waits.dm).toEqual({ kind: "open" })
    expect(sent.map((o) => [o.room, o.dm])).toEqual([[undefined, true]])
    const bot = { name: "bot", pk: "pk-bot", owner: false, at: 0, active: true, kind: "agent" } as Roster[number]
    sent = []
    expect(await post(null, words, { state: fold(messages, [...roster, bot], 0), where: { kind: "dm", with: "bot" } })).toBe(9)
    expect(sent.map((o) => [o.room, o.to, o.dm])).toEqual([[undefined, ["bot"], true]])
  })
})
