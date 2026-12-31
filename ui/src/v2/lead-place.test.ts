import { describe, expect, test } from "bun:test"

import { shows, unreadIn } from "~/chat/conversation"
import type { Channel, Message, Person, Where } from "~/model"
import { navigate, sameWhere, startNav } from "~/nav"
import { personGo } from "~/person-go"
import { agentAlso, agentAt, agentGo, chatOf, placesIn } from "~/v2/lead-place"
import { LEAD_CHAT, leadDirect, placeIn } from "~/v2/one-place"

const person = (name: string, more: Partial<Person> = {}): Person => ({ name, kind: "agent", owner: false, you: false, presence: "online", lastSeen: 0, joined: 0, messages: 0, ...more })
const people = [person("jow", { kind: "human", you: true }), person("maya", { kind: "human" }), person("atlas"), person("win")]
const channel = { you: "jow", lead: "atlas", people }
const dm = (name: string) => ({ kind: "dm", with: name }) as const

describe("the orchestrator has one chat", () => {
  test("its direct conversation is that chat, and nobody else's is", () => {
    expect(placeIn(channel, dm("atlas"))).toEqual(LEAD_CHAT)
    for (const name of ["win", "maya", "gone"]) expect(placeIn(channel, dm(name))).toEqual(dm(name))
    expect(placeIn(channel, { kind: "task", task: 3 })).toEqual({ kind: "task", task: 3 })
  })

  test("after a change of orchestrator, the one before has its own page again", () => {
    const next = { ...channel, lead: "win" }
    expect(placeIn(next, dm("atlas"))).toEqual(dm("atlas"))
    expect(placeIn(next, dm("win"))).toEqual(LEAD_CHAT)
  })

  test("a person who leads, or an orchestrator who left, keeps the direct conversation", () => {
    expect(leadDirect({ lead: "maya", people })).toBeNull()
    expect(leadDirect({ lead: "gone", people })).toBeNull()
    expect(leadDirect({ people })).toBeNull()
  })

  test("its row goes to its chat and stays there; another agent's row opens its page", () => {
    const main = startNav("a")
    const there = navigate({ ...main, where: dm("win") }, agentGo(channel, "atlas"))
    expect(there.where).toEqual(LEAD_CHAT)
    expect(navigate(there, agentGo(channel, "atlas")).modal).toBeNull()
    expect(agentGo(channel, "win")).toEqual(personGo(channel, "win"))
  })

  test("its chat shows your direct messages with it, and no other direct messages", () => {
    const seen = (where: Where) => shows(LEAD_CHAT, { has: (m) => sameWhere(m.where, leadDirect(channel)!), seen: () => 0 }, { where } as Message)
    expect(seen(LEAD_CHAT)).toBe(true)
    expect(seen(dm("atlas"))).toBe(true)
    expect(seen(dm("win"))).toBe(false)
    expect(seen({ kind: "theirs", between: ["atlas", "maya"] })).toBe(false)
  })

  test("opening an agent's chat marks as new only what is new there", () => {
    const at = (seq: number, from: string, more: Partial<Message> = {}) => ({ seq, from, where: LEAD_CHAT, ...more }) as Message
    const here = { ...channel, rooms: [], directs: [{ with: "win", unread: 0, last: 0, seen: 10, asideSeen: 30 }] } as unknown as Channel
    const fresh = unreadIn(here, dm("win"), agentAlso(people, "win", 30, 35))
    expect(fresh(at(20, "win", { aside: "win" }))).toBe(false)
    expect(fresh(at(31, "win", { aside: "win" }))).toBe(true)
    expect(fresh(at(20, "win", { where: dm("win") }))).toBe(true)
    expect(fresh(at(34, "maya", { to: ["win"] }))).toBe(false)
    expect(fresh(at(36, "maya", { to: ["win"] }))).toBe(true)
    expect(fresh(at(36, "maya", { to: ["atlas"] }))).toBe(false)
  })

  test("an agent that left keeps its chat, with what it wrote", () => {
    const gone = person("gone", { left: true })
    const after = { ...channel, former: [gone, person("mira", { kind: "human", left: true })] }
    expect(agentAt(after, chatOf(after, { where: LEAD_CHAT, aside: "gone" }))).toBe(gone)
    expect(agentAt(after, dm("win"))?.name).toBe("win")
    expect(agentAt(after, LEAD_CHAT)?.name).toBe("atlas")
    for (const where of [dm("mira"), dm("maya"), dm("nobody"), { kind: "task", task: 3 } as const]) expect(agentAt(after, where)).toBeUndefined()
  })

  test("a message opens in the chat of the agent it belongs to, and no place is called general", () => {
    expect(chatOf(channel, { where: LEAD_CHAT, aside: "win" })).toEqual(dm("win"))
    expect(chatOf(channel, { where: LEAD_CHAT })).toEqual(LEAD_CHAT)
    expect(chatOf(channel, { where: dm("atlas") })).toEqual(LEAD_CHAT)
    const places = placesIn({ ...channel, nicknames: new Map([["atlas", "Atlas"]]) })
    expect(places.name(LEAD_CHAT)).toBe("@ Atlas")
    expect(places.name(dm("win"))).toBeUndefined()
  })
})
