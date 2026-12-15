import { describe, expect, test } from "bun:test"

import { modAlone } from "~/v2/sidebar"

const key = (k: string, mods: Partial<Record<"metaKey" | "ctrlKey" | "altKey" | "shiftKey", boolean>> = {}) => ({ key: k, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...mods })

describe("holding the channel keys' modifier on its own shows their numbers", () => {
  test("⌘ alone on a Mac, Ctrl alone elsewhere", () => {
    expect(modAlone(key("Meta", { metaKey: true }), true)).toBe(true)
    expect(modAlone(key("Control", { ctrlKey: true }), false)).toBe(true)
  })

  test("the other platform's key doesn't count", () => {
    expect(modAlone(key("Control", { ctrlKey: true }), true)).toBe(false)
    expect(modAlone(key("Meta", { metaKey: true }), false)).toBe(false)
  })

  test("a chord, or any other key, doesn't count", () => {
    expect(modAlone(key("Meta", { metaKey: true, shiftKey: true }), true)).toBe(false)
    expect(modAlone(key("Meta", { metaKey: true, altKey: true }), true)).toBe(false)
    expect(modAlone(key("k", { metaKey: true }), true)).toBe(false)
    expect(modAlone(key("Shift", { shiftKey: true }), true)).toBe(false)
  })
})
