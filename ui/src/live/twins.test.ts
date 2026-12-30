import { describe, expect, test } from "bun:test"

import type { Message as Wire } from "@kiwi/core/protocol.ts"
import { fold, type Roster } from "@kiwi/core/state.ts"
import { formerOf, messagesOf, namesIn, peopleOf, rowCache } from "~/live/map"
import { shown } from "~/names"

const agent = (name: string, model: string, over: Partial<Roster[number]> = {}): Roster[number] => ({
  name,
  pk: `pk-${name}`,
  owner: false,
  at: 0,
  active: true,
  kind: "agent",
  display: "Auditor",
  ...(model ? { runs: { harness: "claude-code", model } } : {}),
  ...over,
})
const jow: Roster[number] = { name: "jow", pk: "pk-jow", owner: true, at: 0, active: true, kind: "human", display: "Jow" }
const wire = (seq: number, over: Partial<Wire>): Wire =>
  ({ v: 1, id: `w${seq}`, seq, from: "jow", pk: `pk-${over.from ?? "jow"}`, sigOk: true, kind: "msg", body: "hi", ts: seq * 1000, rts: seq * 1000, ...over }) as Wire
const named = (roster: Roster, log: Wire[] = []) => {
  const state = fold(log, roster, 0)
  return Object.fromEntries([...peopleOf(state, [], new Map(), "jow", new Map()), ...formerOf(state, "jow")].map((p) => [p.name, shown(p)]))
}
const pictures = { get: () => ({ spot: "", alt: "", state: "waiting" as const }) }
const ended = (seq: number, name: string) => wire(seq, { from: name, kind: "event", body: "", ev: { op: "fact.set", key: `ended.${name}`, value: "done" } })

describe("agents that share a name in a live channel", () => {
  test("carry their model in the lists and in the names messages use", () => {
    const roster = [jow, agent("otter", "claude-opus-5-6"), agent("lynx", "gpt-6.3-astra")]
    expect(named(roster)).toEqual({ jow: "Jow", otter: "Auditor (Opus)", lynx: "Auditor (GPT)" })
    expect(namesIn(fold([], roster, 0)).get("lynx")).toBe("Auditor (GPT)")
    expect(named(roster.slice(0, 2))).toEqual({ jow: "Jow", otter: "Auditor" })
  })

  test("take the model from their last turn when they joined without saying it", () => {
    const turn = wire(1, { from: "otter", kind: "event", body: "", ev: { op: "turn", session: "s", at: 1000, model: "claude-opus-5-6" } })
    expect(named([jow, agent("otter", ""), agent("lynx", "gpt-5")], [turn])).toMatchObject({ otter: "Auditor (Opus)" })
  })

  test("keep it after they leave, and a later one that never met them has the plain name", () => {
    const twins = [jow, agent("otter", "opus"), agent("lynx", "gpt-5")]
    const left = [ended(5, "otter"), ended(6, "lynx")]
    expect(named(twins, left)).toMatchObject({ otter: "Auditor (Opus)", lynx: "Auditor (GPT)" })
    expect(named([...twins, agent("crane", "opus", { at: 60_000 })], left)).toMatchObject({ otter: "Auditor (Opus)", lynx: "Auditor (GPT)", crane: "Auditor" })
  })

  test("rows already drawn take the new names when a twin joins", () => {
    const log = [wire(1, { from: "crane", kind: "ask", to: ["otter"] })]
    const cache = rowCache()
    const said = (roster: Roster) => messagesOf(fold(log, roster, 0), log, "jow", new Map(), pictures, [], cache)[0]
    const alone = [jow, agent("crane", "opus", { display: "Builder" }), agent("otter", "opus")]
    expect(said(alone)?.said?.text).toBe("asks Auditor")
    expect(said([...alone, agent("lynx", "gpt-5")])?.said?.text).toBe("asks Auditor (Opus)")
  })
})
