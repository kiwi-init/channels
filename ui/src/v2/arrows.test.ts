import { describe, expect, test } from "bun:test"
import { arrowTarget, rankMove } from "~/v2/arrows"

test("↓ and ↑ step one row and stop at the ends", () => {
  expect(arrowTarget("ArrowDown", 0, 3)).toBe(1)
  expect(arrowTarget("ArrowDown", 2, 3)).toBe(2)
  expect(arrowTarget("ArrowUp", 1, 3)).toBe(0)
  expect(arrowTarget("ArrowUp", 0, 3)).toBe(0)
})

test("from outside the rows, ↓ lands on the first and ↑ on the last", () => {
  expect(arrowTarget("ArrowDown", -1, 3)).toBe(0)
  expect(arrowTarget("ArrowUp", -1, 3)).toBe(2)
})

test("Home and End jump to the ends; other keys and empty lists do nothing", () => {
  expect(arrowTarget("Home", 2, 3)).toBe(0)
  expect(arrowTarget("End", 0, 3)).toBe(2)
  expect(arrowTarget("Enter", 1, 3)).toBeNull()
  expect(arrowTarget("ArrowDown", -1, 0)).toBeNull()
})

describe("a dealt card's place in its role moves with the keyboard", () => {
  const key = (k: string, mods: Partial<Record<"altKey" | "ctrlKey" | "metaKey" | "shiftKey", boolean>> = {}) => ({ key: k, altKey: true, ctrlKey: false, metaKey: false, shiftKey: false, ...mods })
  test("Alt+↑ and Alt+↓ move it one place and stop at the ends", () => {
    expect(rankMove(key("ArrowUp"), 1, 3)).toBe(0)
    expect(rankMove(key("ArrowDown"), 1, 3)).toBe(2)
    expect(rankMove(key("ArrowUp"), 0, 3)).toBeNull()
    expect(rankMove(key("ArrowDown"), 2, 3)).toBeNull()
  })
  test("Alt+Home and Alt+End send it first or last", () => {
    expect(rankMove(key("Home"), 2, 3)).toBe(0)
    expect(rankMove(key("End"), 0, 3)).toBe(2)
    expect(rankMove(key("Home"), 0, 3)).toBeNull()
  })
  test("Delete or Backspace takes it off the role; plain arrows and other modifiers do nothing", () => {
    expect(rankMove(key("Delete", { altKey: false }), 1, 3)).toBe("lift")
    expect(rankMove(key("Backspace", { altKey: false }), 1, 3)).toBe("lift")
    expect(rankMove(key("ArrowUp", { altKey: false }), 1, 3)).toBeNull()
    expect(rankMove(key("ArrowUp", { metaKey: true }), 1, 3)).toBeNull()
    expect(rankMove(key("Delete", { altKey: false, shiftKey: true }), 1, 3)).toBeNull()
  })
})
