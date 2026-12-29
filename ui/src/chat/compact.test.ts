import { expect, test } from "bun:test"

import { compactAt } from "~/chat/conversation"
import type { Message } from "~/model"

const at = 1_800_000_000_000
const row = (seq: number, more: Partial<Message> = {}) => ({ seq, from: "maya", at: at + seq, where: { kind: "room", room: "general" }, ...more }) as Message

test("a new ask after a reply gets its own name and time, so it doesn't read as part of the reply", () => {
  expect(compactAt([row(1), row(2)], 1)).toBe(true)
  expect(compactAt([row(1, { inThread: 9 }), row(2, { inThread: 9 })], 1)).toBe(true)
  expect(compactAt([row(1, { inThread: 9 }), row(2)], 1)).toBe(false)
})
