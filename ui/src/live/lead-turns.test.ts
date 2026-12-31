import { describe, expect, test } from "bun:test"
import type { LeadTurn, TurnAnswer, TurnSend } from "@kiwi/core/lead-turns.ts"

import { goesStraight, lastOwn } from "~/chat/compose-edit"
import { localWords } from "~/chat/local-note"
import { aimed, localSeq, submit, takesDirect, withTurns, type Said } from "~/live/lead-turns"
import type { Message, Where } from "~/model"
import { wrote, wordsRaw } from "~/words"

const general: Where = { kind: "room", room: "general" }
const who = { me: "jow", lead: "atlas" }
const row = (seq: number, from: string, at: number, text = `#${seq}`): Message => ({ seq, from, at, text: wrote(text), where: general })
const wire = (seq: number, from: string, id: string): Said => ({ seq, from, id })
const turn = (id: string, at: number, more: Partial<LeadTurn> = {}): LeadTurn => ({
  id,
  at,
  payload: { id, from: "jow", body: `ask ${id}` },
  session: "given",
  copy: { state: "waiting" },
  reply: null,
  ...more,
})
const answered = (id: string, at: number, copy: NonNullable<LeadTurn["reply"]>["copy"] = { state: "waiting" }) => ({
  session: "answered" as const,
  reply: { id: `${id}-r`, body: `answer ${id}`, at, answers: [id], copy },
})
const read = (rows: Message[]) => rows.map((m) => `${m.from}: ${wordsRaw(m.text)}`)

describe("a message and its answer show once", () => {
  test("with the relay blocked, both come from the daemon, in the order they were said", () => {
    const out = withTurns([row(1, "maya", 10)], [wire(1, "maya", "m1")], [turn("a", 20, answered("a", 30)), turn("b", 40)], who)
    expect(read(out)).toEqual(["maya: #1", "jow: ask a", "atlas: answer a", "jow: ask b"])
    expect(out[2]!.inThread).toBe(out[1]!.seq)
  })

  test("once the channel's copies are here, only those show, at the time they were said", () => {
    const rows = [row(1, "maya", 10), row(2, "jow", 5_000, "ask a"), row(3, "atlas", 5_001, "answer a")]
    const wires = [wire(1, "maya", "m1"), wire(2, "jow", "a"), wire(3, "atlas", "a-r")]
    const out = withTurns(rows, wires, [turn("a", 20, { ...answered("a", 30, { state: "published", seq: 3 }), copy: { state: "published", seq: 2 } })], who)
    expect(out.map((m) => [m.seq, m.at])).toEqual([
      [1, 10],
      [2, 20],
      [3, 30],
    ])
  })

  test("a copy that is published but not here yet still shows from the daemon, and an older one outside the loaded part doesn't", () => {
    const wires = [wire(8, "maya", "m8")]
    const out = withTurns([row(8, "maya", 10)], wires, [turn("old", 1, { copy: { state: "published", seq: 3 } }), turn("new", 20, { copy: { state: "published", seq: 9 } })], who)
    expect(read(out)).toEqual(["maya: #8", "jow: ask new"])
  })

  test("the row waiting for the daemon's answer gives way to the daemon's own", () => {
    const seq = localSeq({ id: "a", from: "jow" }, 77)
    const out = withTurns([{ ...row(seq, "jow", 20, "ask a"), pending: true }], [], [turn("a", 20)], who)
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ seq: -77, local: { id: "a", copy: { state: "waiting" } } })
  })

  test("someone else's message with the same ID doesn't stand in for yours", () => {
    const out = withTurns([row(1, "maya", 10)], [wire(1, "maya", "a")], [turn("a", 20)], who)
    expect(read(out)).toEqual(["maya: #1", "jow: ask a"])
  })

  test("someone else's message with the same ID keeps its own time", () => {
    const out = withTurns([row(1, "maya", 100)], [wire(1, "maya", "a")], [turn("a", 20)], who)
    expect(out.find((m) => m.from === "maya")!.at).toBe(100)
  })

  test("a reply that names only an ID two authors share shows no parent, and an answer still shows its question", () => {
    const reply = turn("b", 40, { payload: { id: "b", from: "jow", body: "ask b", reIds: ["a"] } })
    const parentOf = (rows: Message[], words: string) => rows.find((m) => m.seq === rows.find((x) => wordsRaw(x.text) === words)!.inThread)
    const alone = withTurns([], [], [turn("a", 20), reply], who)
    expect(wordsRaw(parentOf(alone, "ask b")!.text)).toBe("ask a")
    const asked = turn("a", 20, answered("a", 30))
    for (const shared of [
      withTurns([row(1, "maya", 10)], [wire(1, "maya", "a")], [asked, reply], who),
      withTurns([], [], [asked, turn("c", 25, { session: "answered", reply: { id: "a", body: "answer c", at: 35, answers: ["c"], copy: { state: "waiting" } } }), reply], who),
    ]) {
      expect(parentOf(shared, "ask b")).toBeUndefined()
      expect(wordsRaw(parentOf(shared, "answer a")!.text)).toBe("ask a")
    }
  })

  test("times never run backwards when others wrote during an outage", () => {
    const rows = [row(1, "maya", 100), row(2, "jow", 5_000)]
    const out = withTurns(rows, [wire(1, "maya", "m1"), wire(2, "jow", "a")], [turn("a", 20, { copy: { state: "published", seq: 2 } })], who)
    expect(out.map((m) => m.at)).toEqual([100, 100])
  })

  test("a message taken back is gone, and one answer to two messages shows once", () => {
    const shared = { id: "r", body: "both", at: 50, answers: ["a", "b"], copy: { state: "waiting" as const } }
    const out = withTurns([], [], [turn("gone", 1, { session: "withdrawn" }), turn("a", 20, { reply: shared }), turn("b", 30, { reply: shared })], who)
    expect(read(out)).toEqual(["jow: ask a", "jow: ask b", "atlas: both"])
  })
})

describe("which messages go straight in", () => {
  const reach = { takes: true as const, images: false, midTurn: "after" as const }
  test("plain words in the orchestrator's chat, to nobody or to the orchestrator", () => {
    expect(takesDirect(reach, "atlas", general, {}, {})).toBe(true)
    expect(takesDirect(reach, "atlas", general, { to: ["atlas", "win"] }, {})).toBe(true)
  })

  test("everything else goes through the channel", () => {
    expect(takesDirect(reach, "atlas", general, { to: ["win"] }, {})).toBe(false)
    expect(takesDirect(reach, "atlas", { kind: "dm", with: "win" }, {}, {})).toBe(false)
    expect(takesDirect(reach, "atlas", { kind: "task", task: 4 }, {}, {})).toBe(false)
    expect(takesDirect(reach, "atlas", general, {}, { side: true })).toBe(false)
    expect(takesDirect(reach, "atlas", general, { images: [{ name: "a", mime: "image/png", data: "" }] }, {})).toBe(false)
    expect(takesDirect({ takes: false, code: "not_hosted", why: "" }, "atlas", general, {}, {})).toBe(false)
    expect(takesDirect(null, "atlas", general, {}, {})).toBe(false)
  })
})

describe("submitting", () => {
  const send: TurnSend = { room: "r", agent: "atlas", agentPk: "pk", id: "a", body: "hi" }
  const answering = (...got: (TurnAnswer | Error)[]) => {
    const ids: string[] = []
    return {
      ids,
      leadSend: async (s: TurnSend) => {
        ids.push(s.id)
        const next = got.shift()
        if (!next || next instanceof Error) throw next ?? new Error("no more")
        return next
      },
    }
  }

  test("no answer sends the same ID again, and an ID the daemon already has counts as taken", async () => {
    const b = answering(new Error("timeout"), { refused: "id_reused", why: "" })
    expect((await submit(b, send)).sent).toBe("taken")
    expect(b.ids).toEqual(["a", "a"])
  })

  test("never answered is unsure, not refused, so it doesn't also go through the channel", async () => {
    expect(await submit(answering(new Error("1"), new Error("2"), new Error("3")), send)).toEqual({ sent: "unsure" })
  })

  test("a refusal is final at once", async () => {
    const b = answering({ refused: "harness_cant", why: "no" })
    expect(await submit(b, send)).toEqual({ sent: { refused: "harness_cant", why: "no" } })
    expect(b.ids).toHaveLength(1)
  })
})

test("a reply points at the channel's number once there is one, and at the message's ID until then", () => {
  const seq = localSeq({ id: "q", from: "jow" })
  const at = (replyTo: number, messages: readonly Said[], turns: readonly LeadTurn[]) => aimed({ replyTo }, { messages, turns, lead: "atlas" })
  expect(at(12, [], [])).toEqual({ replyTo: 12 })
  expect(at(seq, [], [turn("q", 1)])).toEqual({ replyId: "q", replyFrom: "jow" })
  expect(at(seq, [], [turn("q", 1, { copy: { state: "published", seq: 40 } })])).toEqual({ replyTo: 40, replyFrom: "jow" })
  expect(at(seq, [wire(41, "jow", "q")], [turn("q", 1)])).toEqual({ replyTo: 41, replyFrom: "jow" })
  expect(at(seq, [wire(41, "someone", "q")], [turn("q", 1)])).toEqual({ replyId: "q", replyFrom: "jow" })
  expect(at(-999_999, [], [])).toEqual({})
})

test("a message says when its copy is late, refused or unknown, and stays quiet while all is well", () => {
  const said = (state: "waiting" | "refused" | "unknown" | "published", late: boolean) => localWords({ id: "a", copy: { state } }, "Atlas", late)
  expect(said("waiting", false)).toEqual([])
  expect(said("waiting", true)).toEqual(["Not in the channel yet"])
  expect(said("refused", false)).toEqual(["Couldn't be copied to the channel"])
  expect(said("unknown", false)).toEqual(["May already be in the channel; not sent again"])
  expect(said("published", true)).toEqual([])
})

test("Up doesn't edit an older message when your last one can't be edited yet", () => {
  const old: Message = { ...row(1, "jow", 1), canChange: true }
  expect(lastOwn([old], general)).toBe(old)
  expect(lastOwn([old, { ...row(-5, "jow", 2), local: { id: "a", copy: { state: "waiting" }, mine: true } }], general)).toBeUndefined()
})

test("what goes straight to the orchestrator skips the chat's shared doc, and other files still go in it", () => {
  const general: Where = { kind: "room", room: "general" }
  const file = (mime: string) => ({ name: "a", mime, data: "aGk=" })
  expect(goesStraight({ images: true }, general, [])).toBe(true)
  expect(goesStraight({ images: true }, general, [file("image/png")])).toBe(true)
  expect(goesStraight({ images: true }, general, [file("application/pdf")])).toBe(false)
  expect(goesStraight({ images: false }, general, [file("image/png")])).toBe(false)
  expect(goesStraight({ images: true }, { kind: "dm", with: "atlas" }, [])).toBe(false)
  expect(goesStraight(undefined, general, [])).toBe(false)
})
