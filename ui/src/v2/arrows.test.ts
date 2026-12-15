import { expect, test } from "bun:test"
import { arrowTarget } from "~/v2/arrows"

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
