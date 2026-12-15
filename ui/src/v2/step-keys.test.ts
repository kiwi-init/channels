import { describe, expect, test } from "bun:test"

import { stepChannel, stepOf } from "~/v2/step-keys"

const key = (k: string, mods: Partial<Record<"metaKey" | "ctrlKey" | "altKey" | "shiftKey", boolean>> = {}) => ({ key: k, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...mods })

describe("⌥⌘↑ and ⌥⌘↓ step through the sidebar's channels", () => {
  test("⌥⌘ on a Mac, Ctrl+Alt elsewhere, with the up or down arrow", () => {
    expect(stepOf(key("ArrowUp", { metaKey: true, altKey: true }), true)).toBe(-1)
    expect(stepOf(key("ArrowDown", { metaKey: true, altKey: true }), true)).toBe(1)
    expect(stepOf(key("ArrowDown", { ctrlKey: true, altKey: true }), false)).toBe(1)
  })

  test("any other chord is left alone", () => {
    expect(stepOf(key("ArrowDown", { metaKey: true }), true)).toBeNull()
    expect(stepOf(key("ArrowDown", { altKey: true }), true)).toBeNull()
    expect(stepOf(key("ArrowDown", { metaKey: true, altKey: true, shiftKey: true }), true)).toBeNull()
    expect(stepOf(key("ArrowLeft", { metaKey: true, altKey: true }), true)).toBeNull()
    expect(stepOf(key("ArrowDown", { ctrlKey: true, altKey: true }), true)).toBeNull()
  })

  test("moves one row, and stops at the ends instead of jumping round", () => {
    const codes = ["a", "b", "c"]
    expect(stepChannel(codes, "b", 1)).toBe("c")
    expect(stepChannel(codes, "b", -1)).toBe("a")
    expect(stepChannel(codes, "c", 1)).toBeNull()
    expect(stepChannel(codes, "a", -1)).toBeNull()
  })

  test("from Home, down opens the first channel and up the last", () => {
    expect(stepChannel(["a", "b", "c"], null, 1)).toBe("a")
    expect(stepChannel(["a", "b", "c"], null, -1)).toBe("c")
    expect(stepChannel([], null, 1)).toBeNull()
  })
})
