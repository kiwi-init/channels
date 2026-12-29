import { describe, expect, test } from "bun:test"
import type { SessionRow } from "@kiwi/core/agent-session.ts"

import type { Message } from "~/model"
import { blocksOf, keepRows, lastRows, placeRows, stretchesOf } from "~/v2/session-rows"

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

const prompt = (at: number): SessionRow => ({ id: `p${at}`, at, kind: "prompt", text: "A message waits" })
const kiwi = (at: number, about: string): SessionRow => ({ ...tool(at), about }) as SessionRow
const drawn = (rows: SessionRow[], posts: number[], from: number, to: number | null, working = false, asks: number[] = []) =>
  stretchesOf(placeRows(rows, { posts, asks }, working), from, to).map((s) => [s.kind, ...s.rows.map((r) => r.id)])

describe("the orchestrator's work between two messages of the main chat", () => {
  const answered = [prompt(2), kiwi(3, "kiwi listen --now"), kiwi(4, "kiwi reply 1"), text(6)]

  test("a turn that posted folds its closing note in with its steps, before the message", () => {
    expect(drawn(answered, [5], 1, 5)).toEqual([["fold", "p2", "t3", "t4", "x6"]])
    expect(drawn(answered, [5], 5, null)).toEqual([])
  })

  test("work after the last post keeps its place, folded with its closing note", () => {
    const rows = [prompt(2), kiwi(4, "kiwi reply 1"), tool(6), text(7)]
    expect(drawn(rows, [5], 1, 5)).toEqual([["fold", "p2", "t4"]])
    expect(drawn(rows, [5], 5, null)).toEqual([["fold", "t6", "x7"]])
  })

  test("a turn that posted nothing shows its text, with or without steps", () => {
    expect(drawn([prompt(2), text(3)], [], 1, null)).toEqual([
      ["fold", "p2"],
      ["said", "x3"],
    ])
    expect(drawn([prompt(2), tool(3), text(4)], [], 1, 9)).toEqual([
      ["fold", "p2", "t3"],
      ["said", "x4"],
    ])
  })

  test("one turn's post doesn't hide the text of the turn after it", () => {
    expect(drawn([...answered, prompt(8), text(9)], [5], 5, null)).toEqual([
      ["fold", "p8"],
      ["said", "x9"],
    ])
  })

  test("a message that arrives mid-turn, after the post, doesn't bring the echo back", () => {
    const rows = [prompt(2), kiwi(4, "kiwi reply 1"), prompt(6), text(7)]
    expect(drawn(rows, [5], 5, null)).toEqual([])
    expect(drawn(rows, [5], 1, 5)).toEqual([["fold", "p2", "t4", "p6", "x7"]])
    expect(drawn([prompt(2), kiwi(4, "kiwi reply 1"), prompt(6), prompt(7), tool(8), text(9)], [5], 5, null)).toEqual([["fold", "p6", "p7", "t8", "x9"]])
  })

  test("an answer to what a person wrote after the post still shows", () => {
    const rows = [prompt(2), kiwi(4, "kiwi reply 1"), prompt(7), text(8)]
    expect(drawn(rows, [5], 6, null, false, [1, 6])).toEqual([
      ["fold", "p7"],
      ["said", "x8"],
    ])
  })

  test("a turn stopped in the middle of a step doesn't take in the next one", () => {
    const rows = [prompt(2), kiwi(3, "kiwi reply 1"), { ...tool(6), state: "stopped" } as SessionRow, prompt(8), text(9)]
    expect(drawn(rows, [5], 5, null)).toEqual([
      ["fold", "t6", "p8"],
      ["said", "x9"],
    ])
  })

  test("every finished row shows once, in a fold or as text", () => {
    const rows = [...answered, prompt(8), { id: "c", at: 9, kind: "compacted" } as SessionRow, tool(10), text(11)]
    const all = [drawn(rows, [5], 1, 5), drawn(rows, [5], 5, null)].flat().flatMap(([, ...ids]) => ids)
    expect(all.sort()).toEqual(rows.map((r) => r.id).sort())
  })

  test("a turn at work shows live, and its last words wait to be known as an echo once it posted", () => {
    const rows = [prompt(2), tool(3), text(6)]
    expect(drawn(rows, [], 1, null, true)).toEqual([["live", "t3", "x6"]])
    expect(drawn(rows, [5], 5, null, true)).toEqual([])
    expect(drawn([...rows, tool(7)], [5], 5, null, true)).toEqual([["live", "x6", "t7"]])
  })

  test("a step still running shows after the newest message, even one that came later", () => {
    const rows = [prompt(2), { ...tool(3), state: "running" } as SessionRow]
    expect(drawn(rows, [], 1, 9, true)).toEqual([["fold", "p2"]])
    expect(drawn(rows, [], 9, null, true)).toEqual([["live", "t3"]])
  })

  test("a failure at the end shows, even after a post", () => {
    const failed: SessionRow = { id: "f", at: 6, kind: "failed", text: "limit reached" }
    expect(drawn([prompt(2), kiwi(4, "kiwi reply 1"), tool(6), { ...failed, at: 7 }], [5], 5, null)).toEqual([
      ["fold", "t6"],
      ["said", "f"],
    ])
    expect(drawn([prompt(2), kiwi(4, "kiwi reply 1"), failed], [5], 5, null)).toEqual([["said", "f"]])
  })
})

test("a prompt and a closing text that are chat messages themselves aren't shown again as the session's", () => {
  const rows: SessionRow[] = [
    { id: "1", at: 10, kind: "prompt", text: "ship it", message: "a" },
    { id: "2", at: 11, kind: "tool", does: "run", tool: "Bash", state: "done" },
    { id: "3", at: 12, kind: "text", text: "Shipped.", message: "a-r" },
  ]
  expect(placeRows(rows, { posts: [12], asks: [10] }, false).map((p) => p.row.id)).toEqual(["2"])
})
