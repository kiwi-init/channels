import { describe, expect, test } from "bun:test"
import type { JoinRequest } from "@kiwi/core/membership.ts"
import { leadPass, ownerKey, startingLead } from "~/live/lead-pass"
import { pendingSince } from "~/live/lead-start"

const LEAD_PIN = { id: "lead", name: "Lead", hash: "0".repeat(32) }
const live = (nonce: string, by = "OWNER", persona: object | undefined = LEAD_PIN) => ({ kind: "live", invite: { by, nonce, expiresAt: 1, room: "x", ...(persona ? { persona } : {}) } })
const req = (over: Partial<JoinRequest> & { nonce?: string } = {}): JoinRequest => {
  const { nonce = "n1", ...rest } = over
  return { name: "calm-heron", kind: "agent", id: nonce, pk: "a", invite: live(nonce), ...rest } as JoinRequest
}
const STARTS = [
  { id: "a", nonce: "n1", at: 1 },
  { id: "b", nonce: "n2", at: 2 },
]

describe("a coordinator the owner started is let in after a reload", () => {
  test("the owner's key comes from the roster", () => {
    expect(
      ownerKey([
        { pk: "J", owner: false },
        { pk: "OWNER", owner: true },
      ])
    ).toBe("OWNER")
    expect(ownerKey([{ pk: "J", owner: false }])).toBeNull()
  })

  test("only a Lead invite this app started counts", () => {
    expect(startingLead(req(), "OWNER", STARTS)).toBe(true)
    expect(startingLead(req({ nonce: "shared" }), "OWNER", STARTS)).toBe(false)
    expect(startingLead(req(), "OWNER", [{ id: "a", at: 1 }])).toBe(false)
    expect(startingLead(req(), "OWNER", [])).toBe(false)
    expect(startingLead(req(), null, STARTS)).toBe(false)
    expect(startingLead(req({ invite: live("n1", "LEAD") } as never), "OWNER", STARTS)).toBe(false)
    expect(startingLead(req({ invite: live("n1", "OWNER", null as never) } as never), "OWNER", STARTS)).toBe(false)
    expect(startingLead(req({ invite: live("n1", "OWNER", { ...LEAD_PIN, id: "builder" }) } as never), "OWNER", STARTS)).toBe(false)
    expect(startingLead(req({ kind: "human" }), "OWNER", STARTS)).toBe(false)
    expect(startingLead(req({ invite: { kind: "refuse", reason: "invalid" } }), "OWNER", STARTS)).toBe(false)
    expect(startingLead(req({ computer: { revoked: true } } as never), "OWNER", STARTS)).toBe(false)
  })

  test("one pass lets in the newest live start and turns the rest away", () => {
    const older = req({ nonce: "n1" })
    const newer = req({ nonce: "n2" })
    const stranger = req({ nonce: "shared" })
    expect(leadPass([older, newer, stranger], "OWNER", null, STARTS)).toEqual({ admit: newer, deny: [older] })
    expect(leadPass([older], "OWNER", null, STARTS)).toEqual({ admit: older, deny: [] })
    expect(leadPass([older, newer], "OWNER", "owl", STARTS)).toEqual({ admit: null, deny: [older, newer] })
    expect(leadPass([stranger], "OWNER", null, STARTS)).toEqual({ admit: null, deny: [] })
    const replaced = [{ ...STARTS[0]!, cancelled: true as const }, STARTS[1]!]
    expect(leadPass([older], "OWNER", null, replaced)).toEqual({ admit: null, deny: [older] })
    const cancelled = STARTS.map((s) => ({ ...s, cancelled: true as const }))
    expect(leadPass([older, newer], "OWNER", null, cancelled)).toEqual({ admit: null, deny: [older, newer] })
  })

  test("starting counts from the newest start that wasn't cancelled", () => {
    expect(pendingSince(STARTS)).toBe(2)
    expect(pendingSince([STARTS[0]!, { ...STARTS[1]!, cancelled: true }])).toBe(1)
    expect(pendingSince([{ ...STARTS[0]!, cancelled: true }])).toBeUndefined()
    expect(pendingSince(undefined)).toBeUndefined()
  })
})
