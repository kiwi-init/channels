import { afterEach, beforeEach, expect, test } from "bun:test"

import type { SendOptions } from "@kiwi/core/client.ts"
import type { Message as Wire } from "@kiwi/core/protocol.ts"
import { Rejected } from "@kiwi/core/refusals.ts"
import { fold, type ChannelState, type Roster } from "@kiwi/core/state.ts"
import { composerKey, drafts } from "~/chat/drafts"
import { onAnnounce } from "~/kit/toasts"
import { postFromHome } from "~/live/home"
import { changeUnsent, resendOf, unsentIn } from "~/live/unsent"
import type { SendExtras, Where } from "~/model"

const roster: Roster = [
  { name: "jow", pk: "pk-jow", owner: true, at: 0, active: true, kind: "human" },
  { name: "ana", pk: "pk-ana", owner: false, at: 0, active: true, kind: "human" },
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

function post(fail: Error | null, opts: SendExtras = line): Promise<number> {
  const send = async (_: string, o: SendOptions) => {
    sent.push(o)
    if (fail) throw fail
    return 9
  }
  const from = { ch: {}, code: "c", me: "jow", messages, roomId: "r", roster, people: [{ name: "ana", kind: "human" }], state, title: "Team", send }
  return postFromHome(from as unknown as Parameters<typeof postFromHome>[0], direct, "the plan", opts)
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

test("a refused message from the message box takes its pictures along, and its words go back there", async () => {
  const images = [{ name: "plan.png", mime: "image/png", data: "AAAA" }] as unknown as NonNullable<SendExtras["images"]>
  await expect(post(new Rejected("no"), { images })).rejects.toThrow("no")
  expect(sent[0]?.imgs).toEqual(images)
  expect(drafts.get(box)).toBe("the plan")
})
