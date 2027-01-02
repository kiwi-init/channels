import { expect, test } from "bun:test"

import type { Message as Wire } from "@kiwi/core/protocol.ts"
import { fold, type FoldBase, type Roster } from "@kiwi/core/state.ts"
import { messagesOf, rowCache } from "~/live/map"
import type { Run } from "~/live/store"
import { answering } from "~/live/where-is"
import { wordsRaw } from "~/words"

const roster: Roster = ["jow", "maya", "ana"].map((name) => ({ name, pk: `pk-${name}`, owner: name === "jow", at: 0, active: true, kind: "human" }))
const pictures = { get: () => ({ spot: "", alt: "", state: "waiting" as const }) }
const edit = (seq: number, body: string, more: Partial<Wire> = {}): Partial<Wire> => ({ kind: "event", body: "", ev: { op: "msg.edit", seq, body }, ...more })
const said: Record<number, Partial<Wire>> = {
  10: { body: "the typo" },
  11: { body: "only these words" },
  12: { body: "the secret" },
  200: edit(10, "a better word"),
  201: edit(10, "the word"),
  202: edit(11, "not theirs to change", { from: "ana", pk: "pk-ana" }),
  203: edit(12, "another secret"),
  204: { kind: "event", body: "", ev: { op: "msg.delete", seq: 12 } },
}
const line = (seq: number): Wire => ({ v: 1, id: `m${seq}`, seq, from: "maya", pk: "pk-maya", sigOk: true, kind: "msg", body: "hello", ts: seq * 1000, ...said[seq] }) as Wire

function opened(head: number, list?: number[]) {
  const log = Array.from({ length: head }, (_, i) => line(i + 1))
  const kept: { base?: FoldBase } = {}
  fold(log, roster, 0, null, null, null, (b) => void (kept.base = b))
  return { log, state: fold([], roster, 0, null, null, list ? { ...kept.base!, olderEdits: list } : kept.base) }
}

test.each([1_000, 5_010, 6_000])("an old message shows its new words, %i messages later", (head) => {
  const { log, state } = opened(head)
  const shown = new Map(messagesOf(state, log, "jow", new Map(), pictures, []).map((m) => [m.seq, m]))
  expect([wordsRaw(shown.get(10)!.text), shown.get(10)!.edited]).toEqual(["the word", 201_000])
  expect([wordsRaw(shown.get(11)!.text), shown.get(11)!.edited]).toEqual(["only these words", undefined])
  expect([wordsRaw(shown.get(12)!.text), shown.get(12)!.deleted]).toEqual(["", true])
})

test("a row drawn before its edit was loaded is drawn again", () => {
  const { log, state } = opened(6_000)
  const cache = rowCache()
  const words = (rows: Wire[]) => wordsRaw(messagesOf(state, rows, "jow", new Map(), pictures, [], cache).find((m) => m.seq === 10)!.text)
  expect(words(log.filter((m) => m.seq !== 201))).toBe("the typo")
  expect(words(log)).toBe("the word")
})

test("a saved state that names somebody else's edit changes no words", async () => {
  const { log, state } = opened(6_000, [11, 191])
  expect([...state.olderEdits]).toEqual([[11, 202]])
  const shown = messagesOf(state, log, "jow", new Map(), pictures, []).find((m) => m.seq === 11)!
  expect([wordsRaw(shown.text), shown.edited]).toEqual(["only these words", undefined])
  expect((await answering({ ch: {}, me: "jow", messages: log, savedPlaces: undefined, state } as unknown as Run, "room0001", 11, "yes", { re: [11] }))[0]).not.toContain("not theirs")
})

test("an answer from another room quotes the new words, also when the edit has to be fetched", async () => {
  const { log, state } = opened(6_000)
  const ch = {
    olderRows: async (before: number) => ({ rows: [{ seq: before - 1 }] }),
    openRows: async (rows: { seq: number }[]) => rows.map(({ seq }) => log[seq - 1]),
  }
  const quoted = async (messages: Wire[]) => (await answering({ ch, me: "jow", messages, savedPlaces: undefined, state } as unknown as Run, "room0001", 10, "yes", { re: [10] }))[0]
  expect(await quoted(log)).toBe("> `the word`\n\nyes")
  expect(await quoted([])).toBe("> `the word`\n\nyes")
})
