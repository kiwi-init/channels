import { expect, test } from "bun:test"
import { kept, keepSame, keptList } from "~/live/keep"
import type { Message } from "~/model"

const msg = (seq: number): Message => ({ seq, from: "atlas", at: seq, text: `m${seq}`, where: { kind: "room", room: "general" } })

test("rows are kept for the last two channels shown, and a revisit counts as recent", () => {
  const a = msg(1)
  const b = msg(1)
  const c = msg(1)
  kept("keep-a", [a])
  kept("keep-b", [b])
  kept("keep-a", [msg(1), msg(2)])
  kept("keep-c", [c])
  expect(kept("keep-c", [msg(1)])[0]).toBe(c)
  expect(kept("keep-a", [msg(1)])[0]).toBe(a)
  expect(kept("keep-b", [msg(1)])[0]).not.toBe(b)
})

test("a window that slides and grows keeps the rows it still holds", () => {
  const prev = [msg(1), msg(2), msg(3), msg(4)]
  const next = keepSame(prev, [msg(2), msg(3), msg(4), msg(5)])
  expect(next.map((m) => m.seq)).toEqual([2, 3, 4, 5])
  expect(next.slice(0, 3)).toEqual(prev.slice(1))
  for (const [i, row] of next.slice(0, 3).entries()) expect(row).toBe(prev[i + 1]!)
})

test("older rows loaded in front keep the rows behind them", () => {
  const prev = [msg(10), msg(11)]
  const next = keepSame(prev, [msg(3), msg(4), msg(5), msg(6), msg(7), msg(8), msg(10), msg(11)])
  expect(next.at(-2)).toBe(prev[0]!)
  expect(next.at(-1)).toBe(prev[1]!)
})

test("a kept list reuses equal items by key and comes back whole when nothing changed", () => {
  const prev = [
    { name: "ann", seen: 1 },
    { name: "win", seen: 1 },
  ]
  const nameOf = (p: { name: string }) => p.name
  expect(
    keptList(
      prev,
      [
        { name: "ann", seen: 1 },
        { name: "win", seen: 1 },
      ],
      nameOf
    )
  ).toBe(prev)
  const moved = keptList(
    prev,
    [
      { name: "win", seen: 1 },
      { name: "ann", seen: 2 },
      { name: "new", seen: 0 },
    ],
    nameOf
  )
  expect(moved[0]).toBe(prev[1]!)
  expect(moved[1]).not.toBe(prev[0]!)
  expect(moved).toEqual([
    { name: "win", seen: 1 },
    { name: "ann", seen: 2 },
    { name: "new", seen: 0 },
  ])
})
