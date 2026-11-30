import { describe, expect, test } from "bun:test"

import { settled, type Starting } from "./starting.ts"

const at = 1_000_000
const nova: Starting = { code: "kiwi", nick: "nova", pane: "%4", harness: "claude", at }

describe("a started agent's row", () => {
  test("stays while its pane runs without a seat", () => {
    expect(settled([nova], [{ pane: "%4", seat: null }], at + 60_000)).toEqual([])
  })
  test("goes once its pane has a seat: the member row takes over", () => {
    expect(settled([nova], [{ pane: "%4", seat: { code: "kiwi", as: "nova" } }], at + 1_000)).toEqual(["%4"])
  })
  test("stays a moment when its pane isn't listed yet", () => {
    expect(settled([nova], [], at + 5_000)).toEqual([])
  })
  test("goes when its pane stays gone", () => {
    expect(settled([nova], [], at + 11_000)).toEqual(["%4"])
  })
})
