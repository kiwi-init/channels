import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import { setV2Look, v2LookOn, v2Offered, v2Wanted } from "~/v2/flag"

const saved = { storage: Reflect.get(globalThis, "localStorage"), location: Reflect.get(globalThis, "location") }
let kept: Map<string, string>
let reloads = 0

beforeEach(() => {
  kept = new Map()
  reloads = 0
  Reflect.set(globalThis, "localStorage", {
    getItem: (k: string) => kept.get(k) ?? null,
    setItem: (k: string, v: string) => void kept.set(k, v),
    removeItem: (k: string) => void kept.delete(k),
  })
  Reflect.set(globalThis, "location", { search: "", reload: () => void reloads++ })
})

afterEach(() => {
  Reflect.set(globalThis, "localStorage", saved.storage)
  Reflect.set(globalThis, "location", saved.location)
})

describe("the v2 look", () => {
  test("the app's mark offers it on any shell, the address too, and a 0 takes it back", () => {
    expect(v2Wanted("", "1")).toBe(true)
    expect(v2Offered()).toBe(true)
    expect(v2Wanted("", undefined)).toBe(true)
    expect(v2Wanted("", "0")).toBe(false)
    expect(v2Offered()).toBe(false)
    expect(v2Wanted("?v2=1", undefined)).toBe(true)
    expect(v2Wanted("?v2=0", "1")).toBe(false)
  })

  test("the switch turns the offered look off and on again, and reloads each time", () => {
    expect(v2Wanted("", "1")).toBe(true)
    expect(v2LookOn()).toBe(true)
    setV2Look(false)
    expect(reloads).toBe(1)
    expect(v2LookOn()).toBe(false)
    expect(v2Wanted("", "1")).toBe(false)
    expect(v2Offered()).toBe(true)
    setV2Look(true)
    expect(reloads).toBe(2)
    expect(v2Wanted("", "1")).toBe(true)
  })

  test("with storage off, only this load's address or mark decides", () => {
    Reflect.set(globalThis, "localStorage", {
      getItem: () => {
        throw new Error("off")
      },
      setItem: () => {
        throw new Error("off")
      },
      removeItem: () => {
        throw new Error("off")
      },
    })
    expect(v2Wanted("", "1")).toBe(true)
    expect(v2Wanted("", "0")).toBe(false)
    expect(v2Offered()).toBe(false)
    expect(v2LookOn()).toBe(true)
  })
})
