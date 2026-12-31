import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test"

import type { Usage } from "~/model"
import { clearUsage, loadUsage, usageNow } from "~/usage/store"

const base: Usage = { plan: "free", blocked: false, used: 1, limit: 10, channels: 1, resetsAt: 1, upgradeUrl: null }

const settle = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

beforeEach(() => clearUsage())
afterEach(() => setSystemTime())

describe("usage from a signed-out account is dropped", () => {
  test("a load that answers after clearing is ignored", async () => {
    let finish: (u: Usage) => void = () => {}
    loadUsage(() => new Promise<Usage>((ok) => (finish = ok)))
    clearUsage()
    finish(base)
    await settle()
    expect(usageNow()).toBeNull()
  })

  test("after clearing, the next look loads fresh numbers", async () => {
    let answer: Usage = base
    loadUsage(async () => answer)
    await settle()
    expect(usageNow()?.used).toBe(1)
    clearUsage()
    answer = { ...base, used: 2 }
    loadUsage(async () => answer)
    await settle()
    expect(usageNow()?.used).toBe(2)
  })

  test("a load from before clearing doesn't overwrite what came after", async () => {
    let finishOld: (u: Usage) => void = () => {}
    loadUsage(() => new Promise<Usage>((ok) => (finishOld = ok)))
    clearUsage()
    loadUsage(async () => ({ ...base, used: 2 }))
    await settle()
    finishOld({ ...base, used: 9 })
    await settle()
    expect(usageNow()?.used).toBe(2)
  })
})

describe("a request that fails (#3874)", () => {
  const at = Date.UTC(2026, 11, 31, 12)
  const fails = async (): Promise<Usage> => {
    throw new Error("offline")
  }

  test("keeps the last numbers and is tried again after half a minute", async () => {
    setSystemTime(at)
    loadUsage(async () => base)
    await settle()
    setSystemTime(at + 6 * 60_000)
    loadUsage(fails)
    await settle()
    expect(usageNow()?.used).toBe(1)
    const seen: string[] = []
    const next = (name: string) => async () => {
      seen.push(name)
      return { ...base, used: 3 }
    }
    setSystemTime(at + 6 * 60_000 + 29_000)
    loadUsage(next("too soon"))
    setSystemTime(at + 6 * 60_000 + 31_000)
    loadUsage(next("again"))
    await settle()
    expect(seen).toEqual(["again"])
    expect(usageNow()?.used).toBe(3)
  })

  test("an answer without usage still takes the numbers away", async () => {
    loadUsage(async () => base)
    await settle()
    loadUsage(async () => null, true)
    await settle()
    expect(usageNow()).toBeNull()
  })

  test("one from a signed-out account doesn't hold back the next account", async () => {
    let fail: (e: Error) => void = () => {}
    loadUsage(() => new Promise<Usage>((_, no) => (fail = no)))
    clearUsage()
    fail(new Error("offline"))
    await settle()
    loadUsage(async () => ({ ...base, used: 4 }))
    await settle()
    expect(usageNow()?.used).toBe(4)
  })
})
