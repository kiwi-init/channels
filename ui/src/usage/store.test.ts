import { beforeEach, describe, expect, test } from "bun:test"

import type { Usage } from "~/model"
import { clearUsage, loadUsage, usageNow } from "~/usage/store"

const base: Usage = { plan: "free", blocked: false, used: 1, limit: 10, channels: 1, resetsAt: 1, upgradeUrl: null }

const settle = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

beforeEach(() => clearUsage())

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
