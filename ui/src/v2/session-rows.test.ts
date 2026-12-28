import { expect, test } from "bun:test"
import type { SessionRow } from "@kiwi/core/agent-session.ts"

import type { Message } from "~/model"
import { blocksOf, keepRows, lastRows, workBetween } from "~/v2/session-rows"

const text = (at: number): SessionRow => ({ id: `x${at}`, at, kind: "text", text: `${at}` })
const tool = (at: number): SessionRow => ({ id: `t${at}`, at, kind: "tool", does: "run", tool: "Bash", state: "done" })
const said = (seq: number, at: number) => ({ seq, at }) as Message

test("steps in a row make one block, and messages land where they were sent", () => {
  const blocks = blocksOf([text(1), tool(2), tool(3), tool(5), text(6)], [said(9, 4), said(10, 7)], false)
  expect(blocks.map((b) => b.kind)).toEqual(["row", "steps", "message", "steps", "row", "message"])
})

test("messages older than the loaded steps wait for them", () => {
  expect(blocksOf([text(5)], [said(1, 2), said(2, 6)], true).map((b) => b.key)).toEqual(["x5", "m:2"])
  expect(blocksOf([text(5)], [said(1, 2), said(2, 6)], false).map((b) => b.key)).toEqual(["m:1", "x5", "m:2"])
})

test("a row that didn't change stays the same object", () => {
  const was = [text(1), tool(2)]
  const now = keepRows(was, [text(1), { ...tool(2), state: "failed" } as SessionRow])
  expect(now[0]).toBe(was[0]!)
  expect(now[1]).not.toBe(was[1]!)
})

test("the hover shows the last few steps and what was written, without thoughts or marks", () => {
  const thought = (at: number): SessionRow => ({ id: `h${at}`, at, kind: "thought", text: "hm" })
  const said: SessionRow = { id: "x4", at: 4, kind: "text", text: "One **test**\nfails: `join`" }
  const got = lastRows([tool(1), tool(2), tool(3), said, thought(5), tool(6)])
  expect(got.map((r) => r.at)).toEqual([2, 3, 4, 6])
  expect(got[2]).toMatchObject({ text: "One test fails: join" })
})

test("the main chat takes the orchestrator's work between two messages, without what only moves messages", () => {
  const listen: SessionRow = { ...tool(3), about: "kiwi listen --now" } as SessionRow
  const prompt: SessionRow = { id: "p", at: 4, kind: "prompt", text: "A message waits" }
  const rows = [tool(1), tool(2), listen, prompt, text(5), tool(6), tool(9)]
  expect(workBetween(rows, 1, 6, true).map((r) => r.at)).toEqual([2, 5, 6])
  expect(workBetween(rows, 6, null, true).map((r) => r.at)).toEqual([9])
  const running = [...rows, { ...tool(10), state: "running" } as SessionRow]
  expect(workBetween(running, 9, 12, true)).toEqual([])
  expect(workBetween(running, 12, null, true).map((r) => r.at)).toEqual([10])
})
