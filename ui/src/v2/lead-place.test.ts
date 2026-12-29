import { describe, expect, test } from "bun:test"

import { shows } from "~/chat/conversation"
import type { Message, Person, Where } from "~/model"
import { navigate, startNav } from "~/nav"
import { personGo } from "~/person-go"
import { agentGo, leadDirect, MAIN_CHAT, placeIn } from "~/v2/lead-place"

const person = (name: string, more: Partial<Person> = {}): Person => ({ name, kind: "agent", owner: false, you: false, presence: "online", lastSeen: 0, joined: 0, messages: 0, ...more })
const people = [person("jow", { kind: "human", you: true }), person("maya", { kind: "human" }), person("atlas"), person("win")]
const channel = { you: "jow", lead: "atlas", people }
const dm = (name: string) => ({ kind: "dm", with: name }) as const

describe("the orchestrator has one place, the main chat", () => {
  test("its direct conversation is the main chat, and nobody else's is", () => {
    expect(placeIn(channel, dm("atlas"))).toEqual(MAIN_CHAT)
    for (const name of ["win", "maya", "gone"]) expect(placeIn(channel, dm(name))).toEqual(dm(name))
    expect(placeIn(channel, { kind: "task", task: 3 })).toEqual({ kind: "task", task: 3 })
  })

  test("after a change of orchestrator, the one before has its own page again", () => {
    const next = { ...channel, lead: "win" }
    expect(placeIn(next, dm("atlas"))).toEqual(dm("atlas"))
    expect(placeIn(next, dm("win"))).toEqual(MAIN_CHAT)
  })

  test("a person who leads, or an orchestrator who left, keeps the direct conversation", () => {
    expect(leadDirect({ lead: "maya", people })).toBeNull()
    expect(leadDirect({ lead: "gone", people })).toBeNull()
    expect(leadDirect({ people })).toBeNull()
  })

  test("its row goes to the main chat and stays there; another agent's row opens its page", () => {
    const main = startNav("a")
    const there = navigate({ ...main, where: dm("win") }, agentGo(channel, "atlas"))
    expect(there.where).toEqual(MAIN_CHAT)
    expect(navigate(there, agentGo(channel, "atlas")).modal).toBeNull()
    expect(agentGo(channel, "win")).toEqual(personGo(channel, "win"))
  })

  test("the main chat shows your direct messages with it, and no other direct messages", () => {
    const seen = (where: Where) => shows(MAIN_CHAT, leadDirect(channel), { where } as Message)
    expect(seen(MAIN_CHAT)).toBe(true)
    expect(seen(dm("atlas"))).toBe(true)
    expect(seen(dm("win"))).toBe(false)
    expect(seen({ kind: "theirs", between: ["atlas", "maya"] })).toBe(false)
  })
})
