import { beforeAll, describe, expect, test } from "bun:test"

import { generateIdentity, sign, verify, type Identity } from "@kiwi/core/identity.ts"
import type { Event, Message as Wire, Payload } from "@kiwi/core/protocol.ts"
import { fold, type Roster } from "@kiwi/core/state.ts"

import { asideIn } from "~/live/aside"
import { directsOf, leftOutOf, messagesOf, roomsOf } from "~/live/map"
import { lastIn, marksOf } from "~/live/seen-place"
import { spotOf } from "~/live/pictures"
import { leadChatKeeps } from "~/v2/parts"
import { wordsRaw } from "~/words"

const ids: Record<string, Identity> = {}
let roster: Roster = []
let seq = 0
const pictures = { get: (at: number, i: number, alt: string) => spotOf(undefined, `${at}:${i}`, alt) }

async function put(from: string, p: Partial<Payload>): Promise<Wire> {
  seq++
  const signed = await sign(ids[from]!, { v: 1 as const, id: `m${seq}`, from, kind: "msg" as const, body: "", ts: seq, ...p } as Payload)
  return { ...signed, seq, rts: seq, sigOk: await verify(signed) }
}
const ev = (from: string, e: Event) => put(from, { kind: "event", ev: e })
const ask = (body: string) => put("win", { kind: "ask", body, to: ["jon"], esc: true })
const rule = (on: boolean, from = "jon") => ev(from, { op: "main.lead.set", on })

const rows = (log: Wire[], lead: string | null) => messagesOf({ ...fold(log, roster), lead }, log, "jon", new Map(), pictures, []).filter((m) => !m.system)
const inLead = (log: Wire[], lead = "owl"): string[] =>
  rows(log, lead)
    .filter(leadChatKeeps)
    .map((m) => wordsRaw(m.text))
const asides = (log: Wire[], lead: string | null = "owl") => rows(log, lead).flatMap((m) => (m.aside ? [[m.aside, wordsRaw(m.text)]] : []))

beforeAll(async () => {
  for (const n of ["jon", "owl", "win"]) ids[n] = await generateIdentity(n)
  roster = [
    { name: "jon", pk: ids["jon"]!.pk, owner: true, at: 0, active: true, kind: "human" },
    { name: "owl", pk: ids["owl"]!.pk, owner: false, at: 1, active: true, kind: "agent", role: "lead" },
    { name: "win", pk: ids["win"]!.pk, owner: false, at: 2, active: true, kind: "agent" },
  ]
})

describe("what another agent posted where the orchestrator reads is in that agent's chat", () => {
  test("with or without the rule that keeps agents out, asks included", async () => {
    const log = [await put("win", { body: "pushed" }), await ask("which one?"), await put("owl", { body: "ok" }), await put("jon", { body: "thanks" })]
    expect(inLead(log)).toEqual(["ok", "thanks"])
    expect(asides(log)).toEqual([
      ["win", "pushed"],
      ["win", "which one?"],
    ])
  })

  test("a message posted against the rule is left out of both", async () => {
    const log = [await rule(true), await put("win", { body: "against" }), await ask("asked under")]
    expect(asides(log)).toEqual([["win", "asked under"]])
    expect(leftOutOf(fold(log, roster), log, "jon").map((m) => wordsRaw(m.text))).toEqual(["against"])
  })

  test("nothing moves while there is no orchestrator", async () => {
    expect(asides([await put("win", { body: "pushed" })], null)).toEqual([])
  })

  test("what a former orchestrator said stays after the lead changes hands", async () => {
    expect(inLead([await rule(true), await put("owl", { body: "the plan" })], "win")).toEqual(["the plan"])
    expect(inLead([await ev("jon", { op: "role.set", member: "owl", role: "lead" }), await put("owl", { body: "the plan" })], "win")).toEqual(["the plan"])
  })

  test("what a new orchestrator wrote before stays the kind it was: in the orchestrator's chat now, in its own chat again afterwards", async () => {
    const before = await put("win", { body: "found it" })
    const log = [before, await ev("jon", { op: "role.set", member: "win", role: "lead" }), await put("win", { body: "my plan" })]
    expect(inLead(log, "win")).toEqual(["found it", "my plan"])
    expect(inLead(log, "owl")).toEqual(["my plan"])
    expect(asides(log, "owl")).toEqual([["win", "found it"]])
  })

  test("it counts as unread in that agent's chat alone, and reading one chat leaves the other", async () => {
    const log = [await put("win", { body: "old" }), await put("win", { body: "new" }), await put("owl", { body: "ok" })]
    const state = { ...fold(log, roster), lead: "owl" }
    const asideOf = asideIn(state, log)
    const [old, fresh, lead] = log.map((m) => m.seq) as [number, number, number]
    const direct = (seen: Record<string, number>, from: number) => directsOf(state, log, "jon", seen, asideOf, from).find((d) => d.with === "win")
    const unread = (seen: Record<string, number>, from = 0) => [roomsOf(state, log, "jon", seen, 0, asideOf)[0]?.unread, direct(seen, from)?.unread]
    expect(unread({})).toEqual([1, 2])
    expect(unread({}, old)).toEqual([1, 1])
    expect(direct({}, old)).toMatchObject({ seen: 0, asideSeen: old })
    expect(lastIn(log, state, "jon", { kind: "room", room: "general" }, asideOf)).toBe(lead)
    expect(unread({ main: lead }, old)).toEqual([0, 1])
    const win = { kind: "dm", with: "win" } as const
    expect(lastIn(log, state, "jon", win, asideOf)).toBe(fresh)
    expect(unread(marksOf(state, win, "jon", fresh, true))).toEqual([1, 0])
    expect(unread(marksOf(state, win, "jon", fresh, false))).toEqual([1, 2])
  })
})
