import { describe, expect, test } from "bun:test"
import "~/i18n/en/v2"
import { agentStateOf } from "~/agent-state"
import type { Person } from "~/model"
import { lineOf, tally } from "~/v2/lead-state"
import { leadGone, leadStateOf } from "~/v2/parts"

const NOW = 10_000_000

const lead = (more: Partial<Person> = {}): Person => ({
  name: "atlas",
  kind: "agent",
  owner: false,
  you: false,
  presence: "online",
  activity: { state: "idle" },
  reach: "listening",
  lastSeen: NOW,
  joined: 0,
  messages: 0,
  ...more,
})

const leadLine = (person: Person, ended: string | null, now: number) => lineOf(agentStateOf(person, ended, now))

describe("the top bar says whether the orchestrator is there, without a message", () => {
  test("online and listening reads as listening", () => {
    expect(leadLine(lead(), null, NOW)).toEqual({ tone: "listening", word: "listening" })
  })

  test("woken by messages reads as asleep", () => {
    expect(leadLine(lead({ reach: "wakes" }), null, NOW).tone).toBe("asleep")
  })

  test("working carries what it runs and since when", () => {
    expect(leadLine(lead({ activity: { state: "working", tool: "Bash", since: NOW - 5000 } }), null, NOW)).toEqual({ tone: "working", word: "running Bash", since: NOW - 5000 })
  })

  test("offline, or ended with a reason, reads as off", () => {
    expect(leadLine(lead({ presence: "offline" }), null, NOW).tone).toBe("off")
    expect(leadLine(lead(), "its session ended", NOW)).toEqual({ tone: "off", word: "Ended · its session ended" })
  })

  test("not listening, or at its limit, is trouble with the reason", () => {
    expect(leadLine(lead({ presence: "offline", deaf: true }), null, NOW)).toEqual({ tone: "trouble", word: "not listening", why: "not listening: messages won't wake it" })
    expect(leadLine(lead({ activity: { state: "idle", limit: "usage limit until 18:00" } }), null, NOW)).toMatchObject({ tone: "trouble", why: "usage limit until 18:00" })
  })

  test("an offline orchestrator is off even with a stale limit", () => {
    expect(leadLine(lead({ presence: "offline", activity: { state: "idle", limit: "old" } }), null, NOW).tone).toBe("off")
  })
})

describe("a channel's row knows when its orchestrator is off", () => {
  test("working, away, or nothing to say", () => {
    expect(leadStateOf("atlas", [{ name: "atlas", state: "working" }])).toBe("working")
    expect(leadStateOf("atlas", [{ name: "atlas", state: "away" }])).toBe("off")
    expect(leadStateOf("atlas", [{ name: "atlas", state: "deaf" }])).toBe("deaf")
    expect(leadStateOf("atlas", [{ name: "atlas", state: "stopped" }])).toBe("stopped")
    expect(leadGone({ lead: "stopped", coordinator: "atlas" })).toBe("atlas was stopped · no lead is running")
    expect(leadStateOf("atlas", [{ name: "atlas", state: "idle" }])).toBeNull()
    expect(leadStateOf(null, [])).toBeNull()
  })
})

test("time working counts seconds, then minutes, then hours", () => {
  expect([tally(4_000), tally(125_000), tally(3_900_000)]).toEqual(["4s", "2m", "1h 5m"])
})
