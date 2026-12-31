import { afterAll, describe, expect, test } from "bun:test"
import type { JoinRequest } from "@kiwi/core/membership.ts"

const before = globalThis.localStorage
const saved = new Map<string, string>()
let full = false
Object.assign(globalThis, {
  localStorage: {
    getItem: (k: string) => saved.get(k) ?? null,
    setItem: (k: string, v: string) => {
      if (full) throw new DOMException("quota", "QuotaExceededError")
      saved.set(k, v)
    },
    removeItem: (k: string) => saved.delete(k),
  },
})
afterAll(() => Object.assign(globalThis, { localStorage: before }))

const { noteStart } = await import("~/live/lead-start")
const { liveStart, noteNonce, startsOf } = await import("~/live/lead-pass")
const { cancelOn } = await import("~/live/coordinator")

describe("a start is remembered when storage is full", () => {
  test("the next change keeps the start instead of reading the stale copy back", () => {
    full = true
    noteStart("mc2-full", "s1", 10)
    noteNonce("mc2-full", "s1", "n1")
    expect(liveStart("mc2-full", "s1")).toBe(true)
    expect(startsOf("mc2-full")[0]?.nonce).toBe("n1")
    full = false
    noteNonce("mc2-full", "s1", "n2")
    expect(JSON.parse(saved.get("kiwi:v2:lead-starts") ?? "{}")["mc2-full"]?.[0]?.nonce).toBe("n2")
  })
})

describe("cancelling a start", () => {
  test("a deny that throws doesn't undo a cancel that worked", async () => {
    noteStart("mc2-cancel", "s1", 10)
    noteNonce("mc2-cancel", "s1", "n9")
    const request = {
      name: "calm-heron",
      kind: "agent",
      id: "r1",
      pk: "a",
      invite: { kind: "live", invite: { by: "OWNER", nonce: "n9", expiresAt: 1, room: "x", persona: { id: "lead", name: "Lead", hash: "0" } } },
    } as unknown as JoinRequest
    const denied: string[] = []
    const run = {
      roster: [{ pk: "OWNER", owner: true }],
      requests: [request],
      refreshRequests: async () => {},
      ch: {
        deny: async (id: string) => {
          denied.push(id)
          throw new Error("relay dropped")
        },
      },
    } as unknown as Parameters<typeof cancelOn>[0]
    await cancelOn(run, "mc2-cancel")
    expect(denied).toEqual(["r1"])
    expect(liveStart("mc2-cancel", "s1")).toBe(false)
  })
})
