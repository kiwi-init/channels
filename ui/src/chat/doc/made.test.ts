import { expect, test } from "bun:test"

import type { MadeLines } from "~/chat/doc/made"

const opened = async (name: string): Promise<MadeLines> => {
  const fresh: typeof import("~/chat/doc/made") = await import(`~/chat/doc/made?window=${name}`)
  return fresh.madeHere
}

test("a line one window made never counts as made in another window of yours (T1776)", async () => {
  const first = await opened("first")
  first.add("line")
  const second = await opened("second")
  expect([first.has("line"), second.has("line")]).toEqual([true, false])
})
