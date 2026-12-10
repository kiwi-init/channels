import { describe, expect, test } from "bun:test"
import type { JoinRequest } from "@kiwi/core/membership.ts"
import { leadKey, spawnedByLead } from "~/live/coordinator"

const req = (over: Partial<JoinRequest> = {}): JoinRequest =>
  ({ name: "swift-marten", kind: "agent", id: "r1", pk: "a", invite: { kind: "live", invite: { by: "LEAD", nonce: "n", expiresAt: 1, room: "x" } }, ...over }) as JoinRequest

describe("agents the coordinator starts are let in on their own", () => {
  test("the lead's key comes from the roster", () => {
    const roster = [
      { name: "lead-1", pk: "LEAD", active: true },
      { name: "jon", pk: "J", active: true },
    ] as never
    expect(leadKey({ roster, state: { lead: "lead-1" } as never })).toBe("LEAD")
    expect(leadKey({ roster, state: { lead: null } as never })).toBeNull()
  })

  test("only a live, persona-less invite the lead signed counts", () => {
    expect(spawnedByLead(req(), "LEAD")).toBe(true)
    expect(spawnedByLead(req(), null)).toBe(false)
    expect(spawnedByLead(req({ invite: { kind: "live", invite: { by: "OTHER", nonce: "n", expiresAt: 1, room: "x" } } } as never), "LEAD")).toBe(false)
    expect(spawnedByLead(req({ kind: "human" }), "LEAD")).toBe(false)
    expect(spawnedByLead(req({ invite: { kind: "refuse", reason: "invalid" } }), "LEAD")).toBe(false)
    expect(spawnedByLead(req({ invite: { kind: "live", invite: { by: "LEAD", nonce: "n", expiresAt: 1, room: "x", persona: { name: "Lead" } } } } as never), "LEAD")).toBe(false)
  })
})
