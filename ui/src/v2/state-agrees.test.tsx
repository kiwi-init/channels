import "~/i18n/en/v2"

import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { renderToStaticMarkup } from "react-dom/server"

import { stateIn, type AgentState } from "~/agent-state"
import { useStarting } from "~/live/starting"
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

const chipOf = (channel: Channel, listed = false) => shownIn(channel, <LeadChip channel={channel} agent={channel.people[0]} listed={listed} />)
const railOf = (channel: Channel) => shownIn(channel, <AgentList channel={channel} />)
const deckOf = (channel: Channel) => shownIn(channel, <Deck channel={channel} draft={{ text: "", lend: () => ({ back: () => false, gone: () => {} }) }} />)
const tile: ChannelTile = { code: "kiwi", title: "kiwi", state: "member", unread: 0, needsYou: 0, last: 0 }
const cardOf = (channel: Channel) => projectCards([tile], [], channel)[0]

const CASES: { kind: AgentState["kind"]; lead: Partial<Person>; facts?: typeof ended; card: LeadState; label: string }[] = [
  { kind: "ended", lead: {}, facts: ended, card: "off", label: "kiwi, atlas is offline" },
  { kind: "deaf", lead: { presence: "offline", deaf: true, wakes: true }, card: "deaf", label: "kiwi, atlas isn't listening" },
  { kind: "deaf", lead: { presence: "offline", deaf: true }, card: "deaf", label: "kiwi, atlas isn't listening" },
  { kind: "starting", lead: { presence: "offline", deaf: true, starting: true }, card: null, label: "kiwi" },
  { kind: "unarmed", lead: { unarmed: { since: 0, why: "held" }, activity: { state: "idle", limit: "used up" } }, card: null, label: "kiwi" },
  { kind: "limit", lead: { activity: { state: "idle", limit: "used up" } }, card: null, label: "kiwi" },
  { kind: "working", lead: { activity: { state: "working", tool: "Bash" } }, card: "working", label: "kiwi, 1 working" },
  { kind: "waiting", lead: { activity: { state: "waiting" } }, card: null, label: "kiwi" },
  { kind: "command", lead: { reach: "running", activity: { state: "idle", command: { kind: "waits", what: "Run the tests" } } }, card: null, label: "kiwi" },
  { kind: "command", lead: { activity: { state: "idle", command: { kind: "ended", after: 7_200_000 } } }, card: null, label: "kiwi" },
  { kind: "unsure", lead: { activity: { state: "unknown" } }, card: null, label: "kiwi" },
  { kind: "listening", lead: { reach: "listening" }, card: null, label: "kiwi" },
  { kind: "asleep", lead: { presence: "offline", wakes: true }, card: null, label: "kiwi" },
  { kind: "off", lead: { presence: "offline" }, card: "off", label: "kiwi, atlas is offline" },
]

const NOW_WORDS: Partial<Record<AgentState["kind"], string>> = { working: "Running a command", waiting: "Waiting for a person", listening: "Idle", asleep: "Idle" }

const RESTARTS = new Set<AgentState["kind"]>(["ended", "deaf", "off"])

describe("the chip, the rail, the composer line and the card say the same about one agent", () => {
  test.each(CASES)("$kind", ({ kind, lead, facts, card, label }) => {
    const channel = channelOf(lead, facts ? { facts } : {})
    const state = stateIn(channel, agent("atlas", lead))
    expect(state.kind).toBe(kind)
    const word = NOW_WORDS[kind] ?? lineOf(state).word
    const command = lead.activity?.command?.kind === "waits" ? "Running in the background: Run the tests" : word
    expect(chipOf(channel)).toContain(`<span class="v2-lead-word">${command}</span>`)
    expect(railOf(channel)).toContain(`>${command}</span>`)
    const said: Partial<Record<AgentState["kind"], string>> = { listening: "atlas is idle", asleep: "atlas is asleep · your message wakes it", off: "atlas is offline" }
    expect(deckOf(channel)).toContain(`<span class="v2-pulse-text">${said[kind] ?? `atlas · ${command}`}</span>`)
    const shown = cardOf(channel)
    expect(shown?.lead).toBe(card)
    expect(shown && sideLabel(shown)).toBe(label)
  })

  test.each(CASES)("Restart is there only when nothing hears the lead: $kind", ({ kind, lead, facts }) => {
    const channel = channelOf(lead, facts ? { facts } : {})
    expect(chipOf(channel).includes("Restart")).toBe(RESTARTS.has(kind))
    expect(deckOf(channel).includes("Restart")).toBe(RESTARTS.has(kind))
  })

  test.each(CASES)("beside the agents list the chip stays only for Restart: $kind", ({ kind, lead, facts }) => {
    const channel = channelOf(lead, facts ? { facts } : {})
    expect(chipOf(channel, true) !== "").toBe(RESTARTS.has(kind))
  })

  test("away from its own page, an idle orchestrator has no chip", () => {
    const at = (lead: Partial<Person>) => {
      const channel = channelOf(lead)
      return shownIn(channel, <LeadChip channel={channel} />)
    }
    expect(at({ reach: "listening" })).toBe("")
    expect(at({ activity: { state: "waiting" } })).toContain("Waiting for a person")
  })

  test("an agent that left has no chip, so nothing offers to restart it", () => {
    const gone = agent("scout", { presence: "offline", left: true })
    expect(chipOf(channelOf({}, { people: [gone] }))).toBe("")
    expect(chipOf(channelOf({}, { people: [{ ...gone, left: undefined }] }))).not.toBe("")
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

const container = () => ({
  nodeType: 1,
  tagName: "DIV",
  nodeName: "DIV",
  namespaceURI: "http://www.w3.org/1999/xhtml",
  addEventListener() {},
  removeEventListener() {},
  ownerDocument: { addEventListener() {}, removeEventListener() {}, defaultView: { HTMLIFrameElement: class {}, document: { activeElement: null } } },
})

describe("an agent stops being new at one moment, for every place that shows it", () => {
  const NOW = 1_800_000_000_000
  const NONE: never[] = []
  const GLOBALS = ["window", "IS_REACT_ACT_ENVIRONMENT"] as const
  let saved: (readonly [string, unknown])[] = []
  let root: Root | null = null
  let people: Person[] = []
  let renders = 0

  const Probe = ({ given }: { given: Person[] }) => {
    people = useStarting(given, NONE)
    renders++
    return null
  }
  const show = async (given: Person[]) => {
    root ??= createRoot(container() as unknown as HTMLElement)
    await act(async () => root?.render(<Probe given={given} />))
  }
  const hide = async () => {
    await act(async () => root?.unmount())
    root = null
  }
  const pass = (ms: number) => act(async () => void jest.advanceTimersByTime(ms))
  const words = () => {
    const channel = channelOf({}, { people })
    const card = cardOf(channel)
    return {
      chip: /v2-lead-word">([^<]*)</.exec(chipOf(channel))?.[1],
      rail: /v2-rail-meta[^"]*">([^<]*)</.exec(railOf(channel))?.[1],
      line: /v2-pulse-text">([^<]*)</.exec(deckOf(channel))?.[1],
      card: card && sideLabel(card),
      restart: chipOf(channel).includes("Restart") && deckOf(channel).includes("Restart"),
    }
  }

  beforeEach(() => {
    saved = GLOBALS.map((name) => [name, Reflect.get(globalThis, name)] as const)
    Reflect.set(globalThis, "window", globalThis)
    Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true)
    jest.useFakeTimers({ now: NOW })
    renders = 0
  })
  afterEach(async () => {
    await hide()
    jest.useRealTimers()
    for (const [name, was] of saved) Reflect.set(globalThis, name, was)
  })

  test.each([
    ["deaf", { deaf: true }, { chip: "not listening", rail: "not listening", line: "atlas · not listening", card: "kiwi, atlas isn't listening", restart: true }],
    ["off", {}, { chip: "offline", rail: "offline", line: "atlas is offline", card: "kiwi, atlas is offline", restart: true }],
  ] as const)("the chip, the rail, the composer line and the card go from starting to %s together", async (_, more, after) => {
    await show([agent("atlas", { presence: "offline", joined: NOW - 10_000, ...more })])
    const before = { chip: "Starting", rail: "Starting", line: "atlas · Starting", card: "kiwi", restart: false }
    expect(words()).toEqual(before)
    await pass(49_999)
    expect(words()).toEqual(before)
    await pass(1)
    expect(words()).toEqual(after)
  })

  test("two new agents settle each at its own moment, and nothing else renders", async () => {
    const given = [agent("atlas", { presence: "offline", joined: NOW }), agent("win", { presence: "offline", joined: NOW - 20_000 })]
    await show(given)
    expect(people.map((p) => p.starting)).toEqual([true, true])
    await pass(40_000)
    expect(people.map((p) => p.starting)).toEqual([true, undefined])
    await pass(20_000)
    expect(people).toBe(given)
    expect(renders).toBe(3)
    expect(jest.getTimerCount()).toBe(0)
  })

  const deafLead = (joined: number) => [agent("atlas", { presence: "offline", deaf: true, joined })]
  const starting = () => people[0]?.starting === true

  test("a join time ahead of this computer's clock counts as joined now", async () => {
    await show(deafLead(NOW + 10 * 60_000))
    await pass(59_999)
    expect(starting()).toBe(true)
    await pass(1)
    expect(starting()).toBe(false)
    expect(words()).toMatchObject({ chip: "not listening", restart: true })
    expect(jest.getTimerCount()).toBe(0)
  })

  test("a clock set back doesn't make an agent new for longer, or new again", async () => {
    await show(deafLead(NOW))
    await pass(30_000)
    jest.setSystemTime(NOW - 60 * 60_000)
    await show([agent("atlas", { joined: NOW })])
    expect(starting()).toBe(false)
    await show(deafLead(NOW))
    await pass(29_999)
    expect(starting()).toBe(true)
    await pass(1)
    expect(starting()).toBe(false)
    await show(deafLead(NOW))
    expect(starting()).toBe(false)
    expect(jest.getTimerCount()).toBe(0)
  })

  test("new input while an agent is starting doesn't start its minute again", async () => {
    const joined = NOW + 10 * 60_000
    await show(deafLead(joined))
    await pass(25_000)
    await show(deafLead(joined))
    await pass(25_000)
    await show(deafLead(joined))
    await pass(9_999)
    expect(starting()).toBe(true)
    await pass(1)
    expect(starting()).toBe(false)
    await show(deafLead(joined))
    expect(starting()).toBe(false)
  })

  test("an agent first seen a minute after it joined is never starting, even if the clock goes back", async () => {
    await show(deafLead(NOW - 60_000))
    expect(starting()).toBe(false)
    jest.setSystemTime(NOW - 60_000)
    await show(deafLead(NOW - 60_000))
    expect(starting()).toBe(false)
    expect(jest.getTimerCount()).toBe(0)
  })

  test("an agent that left and joined again gets a minute of its own", async () => {
    await show(deafLead(NOW))
    await pass(60_000)
    expect(starting()).toBe(false)
    await show([])
    await show(deafLead(NOW + 60_000))
    expect(starting()).toBe(true)
    await pass(60_000)
    expect(starting()).toBe(false)
  })

  test("a timer waits only while an agent is starting, and goes with its component", async () => {
    const old = agent("old", { presence: "offline" })
    await show([old, agent("here", { joined: NOW }), agent("asleep", { presence: "offline", wakes: true, joined: NOW }), agent("jow", { kind: "human", presence: "offline", joined: NOW })])
    expect(jest.getTimerCount()).toBe(0)
    await show([old, agent("atlas", { presence: "offline", joined: NOW })])
    expect(jest.getTimerCount()).toBe(1)
    await show([old, agent("atlas", { joined: NOW })])
    expect(jest.getTimerCount()).toBe(0)
    await show([agent("atlas", { presence: "offline", joined: NOW })])
    expect(jest.getTimerCount()).toBe(1)
    await hide()
    expect(jest.getTimerCount()).toBe(0)
  })
})
