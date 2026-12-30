import { describe, expect, test } from "bun:test"
import { certUntil, mergeLists, nextLink, readDeviceList, rootLink, type DeviceLink } from "@kiwi/core/devices.ts"
import { generateIdentity, withExchangeKey, type Identity } from "@kiwi/core/identity.ts"
import { keepLists } from "@kiwi/app/forgotten-computers.ts"
import type { JoinRequest } from "@kiwi/core/membership.ts"
import { computerOf, leadKey, spawnedByLead } from "~/live/coordinator"
import { forkStarted, noteFork } from "~/live/fork-starts"
import { startingLead } from "~/live/lead-start"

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

  test("none from a computer on hold, whoever started it", async () => {
    const device = async (name: string) => withExchangeKey(await generateIdentity(name))
    const [person, desk, laptop, box] = await Promise.all([device("person"), device("desk"), device("laptop"), device("box")])
    const until = certUntil(Date.now())
    const grow = async (links: DeviceLink[], signer: Identity, body: Parameters<typeof nextLink>[2]) => {
      const read = await readDeviceList(links)
      if (!read.ok) throw new Error(read.why)
      return [...links, await nextLink(read.list, signer, body)]
    }
    const root = [await rootLink(person, { pk: desk.pk, xpk: desk.xpk!, label: "desk", os: "", as: "desktop" })]
    const withLaptop = await grow(root, desk, { op: "add", device: laptop.pk, dxpk: laptop.xpk!, label: "laptop", os: "", as: "desktop", approve: true, until })
    const base = await grow(withLaptop, desk, { op: "add", device: box.pk, dxpk: box.xpk!, label: "box", os: "", as: "computer", approve: false, until })
    const links = await grow(base, desk, { op: "revoke", device: laptop.pk })
    const held = await grow(base, laptop, { op: "revoke", device: box.pk })
    const computer = { person: person.pk, pk: box.pk }
    const lead = req({ computer } as never)
    const mine = req({ computer, invite: { kind: "live", invite: { by: "OWNER", nonce: "n", expiresAt: 1, room: "x", persona: { id: "lead" } } } } as never)
    const fork = req({ computer, invite: { kind: "live", invite: { by: "OWNER", nonce: "n", expiresAt: 1, room: "x" } } } as never)
    noteFork("code", "n")
    const letsIn = () => [spawnedByLead(lead, "LEAD"), startingLead(mine, "OWNER", [{ id: "a", nonce: "n", at: 1 }]), forkStarted(fork, "code", "OWNER")]
    try {
      expect(letsIn()).toEqual([true, true, true])
      keepLists(await mergeLists([{ links, branches: [held] }]))
      expect(letsIn()).toEqual([false, false, false])
    } finally {
      keepLists(new Map())
    }
  })
})

describe("Stop goes to the computer the agent runs on", () => {
  const computers = [{ machinePk: "MINE", own: true }, { machinePk: "STUDIO" }]

  test("any of the person's apps reads it from the agent's own record", () => {
    expect(computerOf({ from: { pk: "STUDIO", label: "studio" } }, computers)).toEqual({ on: "STUDIO" })
    expect(computerOf({ device: { pk: "STUDIO", label: "studio", as: "computer" } }, computers)).toEqual({ on: "STUDIO" })
  })

  test("an agent on this computer is known to be here, so an old note about another one doesn't count", () => {
    expect(computerOf({ from: { pk: "MINE", label: "laptop" } }, computers)).toEqual({ on: null })
  })

  test("somebody else's computer, or none, is not known", () => {
    expect(computerOf({ from: { pk: "THEIRS", label: "box" } }, computers)).toBeNull()
    expect(computerOf({ device: { pk: "STUDIO", label: "studio", as: "desktop" } }, computers)).toBeNull()
    expect(computerOf({}, computers)).toBeNull()
    expect(computerOf(undefined, computers)).toBeNull()
  })
})
