import { describe, expect, test } from "bun:test"

import type { Online } from "@kiwi/channel/online.ts"
import { fold, type Roster } from "@kiwi/core/state.ts"
import { peopleOf } from "~/live/map"
import type { Channel, Person } from "~/model"
import { statusOf } from "~/shell/status-of"

const roster: Roster = [
  { name: "jow", pk: "pk-jow", owner: true, at: 0, active: true, kind: "human", display: "Jow" },
  { name: "patient-otter", pk: "pk-otter", owner: false, at: 0, active: true, kind: "agent", runs: { harness: "claude" } },
  { name: "honest-wren", pk: "pk-wren", owner: false, at: 0, active: true, kind: "agent", runs: { harness: "claude" } },
]
const state = fold([], roster, 0)
const channel = { tasks: [] } as unknown as Channel
const here = { from: "honest-wren", client: "daemon", reach: "listening", at: 0 } as unknown as Online

describe("the member list says when nothing would wake an agent (#22013)", () => {
  test("an agent whose daemon reports it unreachable is not listening; one that is online, or a person, is not", () => {
    const people = peopleOf(state, roster, new Map([["honest-wren", here]]), "jow", new Map(), ["patient-otter", "honest-wren", "jow"])
    expect(people.map((p) => [p.name, p.deaf ?? false])).toEqual([
      ["jow", false],
      ["patient-otter", true],
      ["honest-wren", false],
    ])
    expect(peopleOf(state, roster, new Map(), "jow", new Map()).some((p) => p.deaf)).toBe(false)
  })

  test("its status says so in words, ahead of its task or when it was last seen", () => {
    const deaf = { name: "patient-otter", kind: "agent", presence: "offline", lastSeen: 0, deaf: true } as Person
    expect(statusOf(deaf, channel)).toBe("not listening: messages won't wake it")
    expect(statusOf({ ...deaf, deaf: undefined }, channel)).not.toContain("not listening")
  })

  test("an agent that ended isn't one that stopped listening", () => {
    const ended = { ...channel, facts: [{ key: "ended.patient-otter", value: "T3 is done", by: "jow", at: 100 }] } as Channel
    const otter = { name: "patient-otter", kind: "agent", presence: "offline", lastSeen: 0, joined: 0, deaf: true } as Person
    expect(statusOf(otter, ended)).not.toContain("not listening")
  })
})
