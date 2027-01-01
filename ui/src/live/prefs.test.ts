import { expect, test } from "bun:test"

import { readPrefs } from "~/live/prefs"

const storeOf = (saved: Record<string, string>) => {
  const m = new Map(Object.entries(saved))
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), m }
}

test("whoever had a colour theme keeps every other setting, and the theme leaves the saved ones once", () => {
  const mine = { id: "mine", name: "Mine", appearance: "dark", base: { background: "#000000", text: "#ffffff", accent: "#ff0000" } }
  const store = storeOf({ "mc.appearance": "light", "ui.prefs": JSON.stringify({ muted: ["a"], darkTheme: "mine", lightTheme: "merino-light", customThemes: [mine] }) })
  expect(readPrefs(store)).toEqual({ muted: ["a"] })
  expect(JSON.parse(store.m.get("ui.prefs") ?? "{}")).toEqual({ muted: ["a"] })
  expect(store.m.get("mc.appearance")).toBe("light")
  const spoiled = storeOf({ "ui.prefs": JSON.stringify({ darkTheme: 7, customThemes: "x" }) })
  expect(readPrefs(spoiled)).toEqual({ muted: [] })
  const kept = readPrefs({
    getItem: () => JSON.stringify({ darkTheme: "abyssal-trench", muted: ["b"] }),
    setItem: () => {
      throw new Error("full")
    },
  })
  expect(kept).toEqual({ muted: ["b"] })
})

test("a new install saves nothing", () => {
  const fresh = storeOf({})
  expect(readPrefs(fresh)).toEqual({ muted: [] })
  expect(fresh.m.size).toBe(0)
})

test("a choice kept from before it went (AFK, Calm, ⌘Enter to send) is dropped without error", () => {
  const kept = readPrefs(storeOf({ "ui.prefs": JSON.stringify({ afk: 10, calm: 5, enterSends: false, muted: ["a"] }) }))
  expect(kept.muted).toEqual(["a"])
  expect(Object.keys(kept)).not.toContain("afk")
  expect(Object.keys(kept)).not.toContain("calm")
  expect(Object.keys(kept)).not.toContain("enterSends")
})

test("folders and the order of tabs leave the saved settings, and the rest stays", () => {
  const store = storeOf({ "ui.prefs": JSON.stringify({ muted: ["a"], folders: [{ id: "f" }], tabOrder: ["a"] }) })
  expect(readPrefs(store).muted).toEqual(["a"])
  const left: unknown = JSON.parse(store.m.get("ui.prefs") ?? "{}")
  expect(left).toEqual(readPrefs(store))
  expect(left).not.toHaveProperty("folders")
  expect(left).not.toHaveProperty("tabOrder")
})
