import { beforeAll, describe, expect, test } from "bun:test"

import { generateIdentity, sign, verify, type Identity } from "@kiwi/core/identity.ts"
import type { Event, Message as Wire, Payload } from "@kiwi/core/protocol.ts"
import { fold, type Roster } from "@kiwi/core/state.ts"

import { leftOutOf, messagesOf, rowCache } from "~/live/map"
import { spotOf } from "~/live/pictures"
import type { Person } from "~/model"
import { mainChatKeeps } from "~/v2/parts"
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

const people = [
  { name: "jon", kind: "human" },
  { name: "owl", kind: "agent" },
  { name: "win", kind: "agent" },
] as Person[]

const inMain = (log: Wire[], lead = "owl"): string[] => {
  const keeps = mainChatKeeps({ lead, people })
  return messagesOf(fold(log, roster), log, "jon", new Map(), pictures, [])
    .filter((m) => !m.system && keeps(m))
    .map((m) => wordsRaw(m.text))
}

beforeAll(async () => {
  for (const n of ["jon", "owl", "win"]) ids[n] = await generateIdentity(n)
  roster = [
    { name: "jon", pk: ids["jon"]!.pk, owner: true, at: 0, active: true, kind: "human" },
    { name: "owl", pk: ids["owl"]!.pk, owner: false, at: 1, active: true, kind: "agent", role: "lead" },
    { name: "win", pk: ids["win"]!.pk, owner: false, at: 2, active: true, kind: "agent" },
  ]
})

describe("the main chat hides only what agents posted while it was kept to the coordinator and people", () => {
  test("a channel without the rule shows every agent's messages, asks included", async () => {
    const log = [await put("win", { body: "pushed" }), await ask("which one?"), await put("owl", { body: "ok" })]
    expect(inMain(log)).toEqual(["pushed", "which one?", "ok"])
  })

  test("messages from before the rule stay, and ones posted against it are left out", async () => {
    const log = [
      await put("win", { body: "before" }),
      await ask("asked before"),
      await rule(true),
      await put("win", { body: "against" }),
      await ask("asked under"),
      await put("owl", { body: "lead" }),
      await rule(false),
      await put("win", { body: "after" }),
      await ask("asked after"),
    ]
    expect(inMain(log)).toEqual(["before", "asked before", "lead", "after", "asked after"])
    expect(leftOutOf(fold(log, roster), log, "jon").map((m) => wordsRaw(m.text))).toEqual(["against"])
  })

  test("what a former coordinator said under the rule stays after the lead changes hands", async () => {
    const log = [await rule(true), await put("owl", { body: "the plan" })]
    expect(inMain(log, "win")).toEqual(["the plan"])
  })

  test("a switch by somebody who isn't the owner changes nothing", async () => {
    const log = [await rule(true, "owl"), await ask("asked")]
    expect(inMain(log)).toEqual(["asked"])
  })

  test("a history loaded from after the switch still knows the rule was on", async () => {
    const on = await rule(true)
    const asked = await ask("asked")
    const state = fold([on, asked], roster)
    expect(messagesOf(state, [asked], "jon", new Map(), pictures, []).map((m) => m.aside)).toEqual([true])
  })

  test("loading the switch that came first corrects the rows already drawn", async () => {
    const asked = await ask("asked")
    const off = await rule(false)
    const on = { ...(await rule(true)), seq: asked.seq - 0.5 }
    const cache = rowCache()
    const state = fold([asked], roster)
    expect(messagesOf(state, [asked], "jon", new Map(), pictures, [], cache)[0]?.aside).toBeUndefined()
    expect(messagesOf(state, [on, asked, off], "jon", new Map(), pictures, [], cache).find((m) => m.seq === asked.seq)?.aside).toBe(true)
  })
})
