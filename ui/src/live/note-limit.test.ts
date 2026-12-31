import { expect, test } from "bun:test"

import { mergeMarks, noteMarks } from "@kiwi/core/note.ts"
import { fold } from "@kiwi/core/state.ts"
import type { Message as Wire } from "@kiwi/core/protocol.ts"
import { roomsOf } from "~/live/map"

const who = (name: string) => ({ name, pk: `pk-${name}`, xpk: "x", owner: name === "jow", at: 0, active: true, kind: "human" }) as never
const wire = (seq: number, over: Partial<Wire>): Wire =>
  ({ v: 1, id: `id-${seq}`, seq, ts: seq, from: "tia", pk: `pk-${over.from ?? "tia"}`, sigOk: true, kind: "msg", body: "hello", ...over }) as Wire

test("a room read on another device keeps its badge on one that was started later, also when the shared note is full", () => {
  const id = "side0001"
  const log = [wire(1, { from: "jow", kind: "event", body: "", ev: { op: "room.create", id, name: "design" } } as Partial<Wire>), wire(40, { room: id }), wire(60, { room: id })]
  const state = fold(log, [who("jow"), who("tia")], 0)
  const asides = Object.fromEntries(Array.from({ length: 1_199 }, (_, i) => [`aside:${String(i).padStart(14, "a")}`, 200 + i]))
  const note = noteMarks({ main: 100, [`room:${id}`]: 40, ...asides })
  const here = mergeMarks({ main: 100 }, note)
  expect(roomsOf(state, log, "jow", here, 100).find((r) => r.id === id)?.unread).toBe(1)
})
