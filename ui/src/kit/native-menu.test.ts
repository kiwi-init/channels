import { describe, expect, test } from "bun:test"
import { nativeMenuAllowed, selectedOnPage } from "~/kit/native-menu"

const el = (inField: boolean) => ({ closest: (selector: string) => (inField && selector.includes("textarea") ? {} : null) })

describe("the browser's own right-click menu (#1002)", () => {
  test("stays off on the app's surface", () => {
    expect(nativeMenuAllowed(el(false), "")).toBe(false)
    expect(nativeMenuAllowed(null, "")).toBe(false)
    expect(nativeMenuAllowed(el(false), "   ")).toBe(false)
  })

  test("still opens in a text field or on selected text, for copy and paste", () => {
    expect(nativeMenuAllowed(el(true), "")).toBe(true)
    expect(nativeMenuAllowed(el(false), "some words")).toBe(true)
  })

  test("a word selected in a text field doesn't keep a message's own menu away", () => {
    expect(selectedOnPage({ isCollapsed: true, toString: () => "a word in the field" })).toBe("")
    expect(selectedOnPage({ isCollapsed: false, toString: () => "some words" })).toBe("some words")
    expect(selectedOnPage(null)).toBe("")
  })
})
