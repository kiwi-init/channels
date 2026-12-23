import { describe, expect, test } from "bun:test"
import { agentStateOf, isDown, stateIn, type AgentState } from "~/agent-state"
import "~/i18n/en/v2"
import type { Channel, Person } from "~/model"
import { lineOf } from "~/v2/lead-state"

const NOW = 10_000_000
const HOOK = "the listen slot is held"
const LIMIT = "usage limit until 18:00"
const unarmed = { since: NOW - 60 * 60_000, why: HOOK }

const agent = (more: Partial<Person> = {}): Person => ({ name: "win", kind: "agent", owner: false, you: false, presence: "online", lastSeen: 0, joined: 0, messages: 0, ...more })

const CASES: [string, Partial<Person>, string | null, AgentState][] = [
  ["ended", {}, "T3 is done", { kind: "ended", why: "T3 is done" }],
  ["deaf", { presence: "offline", deaf: true }, null, { kind: "deaf" }],
  ["starting, before its listener is up", { presence: "offline", deaf: true, starting: true }, null, { kind: "starting" }],
  ["starting, before anything is heard", { presence: "offline", starting: true }, null, { kind: "starting" }],
  ["here within its first seconds", { reach: "listening", starting: true }, null, { kind: "listening" }],
  ["ended beats starting", { presence: "offline", starting: true }, "done", { kind: "ended", why: "done" }],
  ["unarmed", { unarmed }, null, { kind: "unarmed", why: HOOK }],
  ["limit", { activity: { state: "idle", limit: LIMIT } }, null, { kind: "limit", why: LIMIT }],
  ["working", { activity: { state: "working", tool: "Bash", since: 5 } }, null, { kind: "working", text: "running Bash", since: 5 }],
  ["waiting", { activity: { state: "waiting" } }, null, { kind: "waiting", text: "waiting for a person" }],
  [
    "waits for its own command",
    { reach: "running", activity: { state: "idle", command: { kind: "waits", what: "Run the tests" } } },
    null,
    { kind: "command", text: "waits for its command: Run the tests" },
  ],
  ["its command was ended", { activity: { state: "idle", command: { kind: "ended", after: 7_200_000 } } }, null, { kind: "command", text: "its command was ended after 2 hours" }],
  ["limit beats its command", { activity: { state: "idle", limit: LIMIT, command: { kind: "waits", what: "x" } } }, null, { kind: "limit", why: LIMIT }],
  ["offline drops its command", { presence: "offline", activity: { state: "idle", command: { kind: "waits", what: "x" } } }, null, { kind: "off" }],
  ["unsure", { activity: { state: "unknown" } }, null, { kind: "unsure" }],
  ["listening", { reach: "listening", activity: { state: "idle" } }, null, { kind: "listening" }],
  ["asleep, woken through its harness", { reach: "wakes" }, null, { kind: "asleep" }],
  ["asleep, woken by this computer", { presence: "offline", wakes: true }, null, { kind: "asleep" }],
  ["off", { presence: "offline" }, null, { kind: "off" }],
  ["off, with waking turned off", { presence: "offline", wakes: false }, null, { kind: "off" }],
  ["stopped beats deaf", { presence: "offline", deaf: true }, "stopped", { kind: "stopped" }],
  ["ended beats deaf", { presence: "offline", deaf: true }, "done", { kind: "ended", why: "done" }],
  ["deaf beats wakes", { presence: "offline", deaf: true, wakes: true }, null, { kind: "deaf" }],
  ["deaf beats stale work", { presence: "offline", deaf: true, activity: { state: "working" } }, null, { kind: "deaf" }],
  ["unarmed beats limit", { unarmed, activity: { state: "idle", limit: LIMIT } }, null, { kind: "unarmed", why: HOOK }],
  ["limit beats working", { activity: { state: "working", limit: LIMIT } }, null, { kind: "limit", why: LIMIT }],
  ["working beats wakes", { reach: "wakes", activity: { state: "working" } }, null, { kind: "working", text: "thinking" }],
  ["offline drops a stale limit, hook and work", { presence: "offline", unarmed, activity: { state: "working", limit: LIMIT } }, null, { kind: "off" }],
]

describe("one function says what an agent's state is", () => {
  test.each(CASES)("%s", (_, more, ended, state) => {
    expect(agentStateOf(agent(more), ended, NOW)).toEqual(state)
  })

  test("a hook that failed a moment ago isn't an alert yet", () => {
    expect(agentStateOf(agent({ unarmed: { since: NOW, why: HOOK } }), null, NOW)).toEqual({ kind: "listening" })
  })

  test("in a channel, the coordinator's end counts until the agent joins again, whatever turns come in", () => {
    const facts = [{ key: "ended.win", value: "done", by: "lead", at: 100 }]
    const turns = [90, 120].map((at) => ({ seq: at, at, seat: "win", session: `s${at}`, commit: null }))
    expect(stateIn({ facts }, agent(), NOW)).toEqual({ kind: "ended", why: "done" })
    const late: Pick<Channel, "facts" | "turns"> = { facts, turns }
    expect(stateIn(late, agent(), NOW)).toEqual({ kind: "ended", why: "done" })
    expect(stateIn({ facts }, { ...agent(), joined: 110 }, NOW)).toEqual({ kind: "listening" })
  })

  test("an agent a person stopped is stopped, not ended and not deaf", () => {
    const facts = [{ key: "ended.win", value: "stopped", by: "win", at: 100 }]
    expect(stateIn({ facts }, agent({ presence: "offline", deaf: true }), NOW)).toEqual({ kind: "stopped" })
    expect(lineOf({ kind: "stopped" }).word).toBe("Stopped")
    expect(isDown({ kind: "stopped" })).toBe(true)
  })

  test("nothing hears an ended, deaf or off agent", () => {
    const down = CASES.filter(([, more, ended]) => isDown(agentStateOf(agent(more), ended, NOW))).map(([, , , s]) => s.kind)
    expect(new Set(down)).toEqual(new Set(["ended", "stopped", "deaf", "off"]))
  })
})
