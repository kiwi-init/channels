import { expect, test } from "bun:test"
import type { KeyboardEvent } from "react"

import { radioKeys } from "./radio-keys"

function press(key: string, values: readonly string[], value: string) {
  const focused: number[] = []
  const picked: string[] = []
  let prevented = false
  const radios = values.map((_, i) => ({ focus: () => void focused.push(i) }))
  const e = { key, preventDefault: () => void (prevented = true), currentTarget: { querySelectorAll: () => radios } } as unknown as KeyboardEvent<HTMLElement>
  radioKeys(values, value, (v) => void picked.push(v))(e)
  return { picked, focused, prevented }
}

const LIST = ["daily", "weekdays", "weekends", "days", "hourly"]

test("arrows pick the next or previous radio and move focus with the pick, Home and End jump to the ends", () => {
  expect(press("ArrowRight", LIST, "weekdays")).toEqual({ picked: ["weekends"], focused: [2], prevented: true })
  expect(press("ArrowDown", LIST, "weekdays")).toEqual({ picked: ["weekends"], focused: [2], prevented: true })
  expect(press("ArrowLeft", LIST, "weekdays")).toEqual({ picked: ["daily"], focused: [0], prevented: true })
  expect(press("ArrowUp", LIST, "weekdays")).toEqual({ picked: ["daily"], focused: [0], prevented: true })
  expect(press("Home", LIST, "days")).toEqual({ picked: ["daily"], focused: [0], prevented: true })
  expect(press("End", LIST, "daily")).toEqual({ picked: ["hourly"], focused: [4], prevented: true })
})

test("keys that don't move, or would move past an end, leave the pick, the focus and the key alone", () => {
  const still = { picked: [], focused: [], prevented: false }
  expect(press("ArrowLeft", LIST, "daily")).toEqual(still)
  expect(press("ArrowRight", LIST, "hourly")).toEqual(still)
  expect(press("Tab", LIST, "days")).toEqual(still)
  expect(press("a", LIST, "days")).toEqual(still)
})
