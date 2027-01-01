import { afterAll, expect, test } from "bun:test"

import { dropOldKeys } from "~/live/old-keys"

const was = Object.getOwnPropertyDescriptor(globalThis, "localStorage")
afterAll(() => (was ? Object.defineProperty(globalThis, "localStorage", was) : Reflect.deleteProperty(globalThis, "localStorage")))

test("what nothing reads any more goes, and nothing else", () => {
  const disk = new Map([
    ["kiwi:v2", "1"],
    ["kiwi:v2:off", "1"],
    ["mc.panes", "{}"],
    ["mc.back-dismissed", "kiwi/atlas"],
    ["kiwi:v2:column", "320"],
    ["kiwi:draft:k", "{}"],
    ["ui.prefs", "{}"],
    ["mc.tint", "#123456"],
    ["mc.accent", "#123456"],
    ["ui.prefs.oled", "1"],
    ["ui.prefs.cinder", "1"],
    ["ui.prefs.channels-dark", "1"],
    ["kiwi:a11y:reduce-transparency", "on"],
    ["kiwi:a11y:reduce-motion", "on"],
  ])
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { removeItem: (k: string) => void disk.delete(k) } })
  dropOldKeys()
  expect([...disk.keys()]).toEqual(["kiwi:v2:column", "kiwi:draft:k", "ui.prefs", "kiwi:a11y:reduce-motion"])
})
