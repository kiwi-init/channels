import { expect, test } from "bun:test"

import { talkOf } from "~/chat/talk-of"
import type { Message } from "~/model"
import { wrote } from "~/words"

const msg = (seq: number, more: Partial<Message> = {}): Message => ({ seq, from: "win", at: seq, where: { kind: "room", room: "general" }, text: wrote("words"), ...more })

test("the chat keeps messages, asks and left-out rows; task events, joins and GitHub rows go", () => {
  const list = [
    msg(1),
    msg(2, { system: true, task: 12 }),
    msg(3, { system: true }),
    msg(4, { ask: "which one, A or B?" }),
    msg(5, { system: true, leftOut: "Refused: read only" }),
    msg(6, { system: true, github: [] }),
    msg(7),
  ]
  expect(talkOf(list).map((m) => m.seq)).toEqual([1, 4, 5, 7])
})
