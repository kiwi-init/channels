import "~/i18n/en/v2"

import { describe, expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"

import { stateIn, type AgentState } from "~/agent-state"
import type { Channel, ChannelTile, Person } from "~/model"
import { ActContext, AppContext, NavContext, type Act, type Ctx, type Nav } from "~/nav"
import { AgentList, shownAgents } from "~/v2/agents"
import { Deck } from "~/v2/deck"
import { LeadChip } from "~/v2/lead-chip"
import { lineOf } from "~/v2/lead-state"
import { projectCards, sideLabel, type LeadState } from "~/v2/parts"

const agent = (name: string, more: Partial<Person> = {}): Person => ({
  name,
  kind: "agent",
  harness: "claude",
  owner: false,
  you: false,
  presence: "online",
  lastSeen: 0,
  joined: 0,
  messages: 0,
  ...more,
})

const ended = [{ key: "ended.atlas", value: "T3 is done", by: "jow", at: 100 }]

const channelOf = (lead: Partial<Person>, more: Partial<Channel> = {}): Channel => ({
  code: "kiwi",
  title: "kiwi",
  youOwn: true,
  you: "jow",
  lead: "atlas",
  repos: [],
  rooms: [],
  directs: [],
  theirs: [],
  people: [agent("atlas", lead)],
  nicknames: new Map(),
  messages: [],
  tasks: [],
  asks: [],
  connection: "live",
  ...more,
})

function shownIn(channel: Channel, node: React.ReactNode): string {
  const ctx = { app: { channel, actions: {}, harnesses: [] }, go: () => {} } as unknown as Ctx
  const nav = { tab: "chat", where: { kind: "room", room: "general" } } as unknown as Nav
  const act = { actions: {}, go: () => {}, toast: () => {} } as unknown as Act
  return renderToStaticMarkup(
    <AppContext.Provider value={ctx}>
      <NavContext.Provider value={nav}>
        <ActContext.Provider value={act}>{node}</ActContext.Provider>
      </NavContext.Provider>
    </AppContext.Provider>
  ).replaceAll("&#x27;", "'")
}

const chipOf = (channel: Channel) => shownIn(channel, <LeadChip channel={channel} />)
const railOf = (channel: Channel) => shownIn(channel, <AgentList channel={channel} />)
const deckOf = (channel: Channel) => shownIn(channel, <Deck channel={channel} draft={{ text: "", clear: () => {} }} />)
const tile: ChannelTile = { code: "kiwi", title: "kiwi", state: "member", unread: 0, needsYou: 0, last: 0 }
const cardOf = (channel: Channel) => projectCards([tile], [], channel)[0]

const CASES: { kind: AgentState["kind"]; lead: Partial<Person>; facts?: typeof ended; card: LeadState; label: string }[] = [
  { kind: "ended", lead: {}, facts: ended, card: "off", label: "kiwi, atlas is offline" },
  { kind: "deaf", lead: { presence: "offline", deaf: true, wakes: true }, card: "deaf", label: "kiwi, atlas isn't listening" },
  { kind: "deaf", lead: { presence: "offline", deaf: true }, card: "deaf", label: "kiwi, atlas isn't listening" },
  { kind: "starting", lead: { presence: "offline", deaf: true, joined: Date.now() }, card: null, label: "kiwi" },
  { kind: "unarmed", lead: { unarmed: { since: 0, why: "held" }, activity: { state: "idle", limit: "used up" } }, card: null, label: "kiwi" },
  { kind: "limit", lead: { activity: { state: "idle", limit: "used up" } }, card: null, label: "kiwi" },
  { kind: "working", lead: { activity: { state: "working", tool: "Bash" } }, card: "working", label: "kiwi, 1 working" },
  { kind: "waiting", lead: { activity: { state: "waiting" } }, card: null, label: "kiwi" },
  { kind: "unsure", lead: { activity: { state: "unknown" } }, card: null, label: "kiwi" },
  { kind: "listening", lead: { reach: "listening" }, card: null, label: "kiwi" },
  { kind: "asleep", lead: { presence: "offline", wakes: true }, card: null, label: "kiwi" },
  { kind: "off", lead: { presence: "offline" }, card: "off", label: "kiwi, atlas is offline" },
]

const RESTARTS = new Set<AgentState["kind"]>(["ended", "deaf", "off"])

describe("the chip, the rail, the composer line and the card say the same about one agent", () => {
  test.each(CASES)("$kind", ({ kind, lead, facts, card, label }) => {
    const channel = channelOf(lead, facts ? { facts } : {})
    const state = stateIn(channel, agent("atlas", lead))
    expect(state.kind).toBe(kind)
    const { word } = lineOf(state)
    expect(chipOf(channel)).toContain(`<span class="v2-lead-word">${word}</span>`)
    expect(railOf(channel)).toContain(kind === "listening" ? ">Orchestrator</span>" : `>${word}</span>`)
    const said: Partial<Record<AgentState["kind"], string>> = { listening: "atlas is listening", asleep: "atlas is asleep · your message wakes it", off: "atlas is offline" }
    expect(deckOf(channel)).toContain(`<span class="v2-pulse-text">${said[kind] ?? `atlas · ${word}`}</span>`)
    const shown = cardOf(channel)
    expect(shown?.lead).toBe(card)
    expect(shown && sideLabel(shown)).toBe(label)
  })

  test.each(CASES)("Restart is there only when nothing hears the lead: $kind", ({ kind, lead, facts }) => {
    const channel = channelOf(lead, facts ? { facts } : {})
    expect(chipOf(channel).includes("Restart")).toBe(RESTARTS.has(kind))
    expect(deckOf(channel).includes("Restart")).toBe(RESTARTS.has(kind))
  })

  test("the rail keeps the limit and its harness beside a failed hook", () => {
    const channel = channelOf({ unarmed: { since: 0, why: "held" }, activity: { state: "idle", limit: "used up" } })
    expect(railOf(channel)).toContain("listener not armed")
    expect(railOf(channel)).toContain('<span class="v2-agent-limit" title="used up">used up</span>')
  })

  test("the rail lists the lead always, and other agents only while they're here", () => {
    const people = [agent("atlas", { presence: "offline" }), agent("win"), agent("deaf", { presence: "offline", deaf: true }), agent("gone", { presence: "offline" })]
    expect(shownAgents(channelOf({}, { people })).map((p) => p.name)).toEqual(["atlas", "win"])
  })
})
