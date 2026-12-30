import "~/i18n/en/v2"

import { describe, expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"

import type { Channel, Person, Spec } from "~/model"
import { ActContext, AppContext, NavContext, type Act, type Ctx, type Nav } from "~/nav"
import { RailIcons } from "~/v2/rail-icons"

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
const jow: Person = { ...agent("jow"), kind: "human", you: true, owner: true }

const channelOf = (more: Partial<Channel>): Channel => ({
  code: "kiwi",
  title: "kiwi",
  youOwn: true,
  you: "jow",
  lead: "atlas",
  repos: [],
  rooms: [],
  directs: [],
  theirs: [],
  people: [jow, agent("atlas")],
  nicknames: new Map(),
  messages: [],
  tasks: [],
  asks: [],
  connection: "live",
  ...more,
})

function iconsOf(channel: Channel): { label: string; html: string }[] {
  const ctx = { app: { channel, actions: {}, harnesses: [] }, go: () => {} } as unknown as Ctx
  const nav = { tab: "chat", where: { kind: "room", room: "general" } } as unknown as Nav
  const act = { actions: {}, go: () => {}, toast: () => {} } as unknown as Act
  const html = renderToStaticMarkup(
    <AppContext.Provider value={ctx}>
      <NavContext.Provider value={nav}>
        <ActContext.Provider value={act}>
          <RailIcons id="rail" channel={channel} needsOpen={false} toggleNeeds={() => {}} />
        </ActContext.Provider>
      </NavContext.Provider>
    </AppContext.Provider>
  ).replaceAll("&#x27;", "'")
  return [...html.matchAll(/<button.*?<\/button>/g)].map(([b]) => ({ label: /aria-label="([^"]*)"/.exec(b)?.[1] ?? "", html: b }))
}

const iconOf = (channel: Channel, name: string) => iconsOf(channel).find((b) => b.label.startsWith(name))
const markOf = (html = ""): string | undefined => /v2-icon-mark is-(\w+)/.exec(html)?.[1]
const spec = (ask: number, more: Partial<Spec>): Spec => ({ ask, title: `Spec ${ask}`, stage: "working", at: ask, tasks: [], ...more }) as Spec

describe("the panel as icons", () => {
  test("every icon says its name and what it's doing", () => {
    const icons = iconsOf(channelOf({ people: [jow, agent("atlas"), agent("win", { activity: { state: "working", tool: "Bash" } })] }))
    expect(icons.map((i) => i.label)).toEqual(["Board", "atlas, Idle", "win, Running a command", "jow, you"])
  })

  test("working, trouble and off each have their own mark, and an idle agent has none", () => {
    const people = [jow, agent("atlas", { presence: "offline" }), agent("idle"), agent("stuck", { activity: { state: "idle", limit: "used up" } }), agent("win", { activity: { state: "working" } })]
    const channel = channelOf({ people })
    expect(["atlas", "idle", "stuck", "win"].map((n) => markOf(iconOf(channel, n)?.html))).toEqual(["off", undefined, "trouble", "working"])
    expect(iconOf(channel, "stuck")?.label).toContain("used up")
    expect(iconOf(channel, "win")?.html).not.toContain("v2-lead-spin")
  })

  test("unread messages are counted on the icon and in its name", () => {
    const icon = iconOf(channelOf({ people: [jow, agent("atlas"), agent("win")], directs: [{ with: "win", unread: 3, last: 0 }] }), "win")
    expect(icon?.label).toBe("win, Idle, 3 unread")
    expect(icon?.html).toContain('is-asking" aria-hidden="true">3<')
  })

  test("Specs shows one number: bare for how many are open, filled when one waits for you", () => {
    const working = iconOf(channelOf({ specs: [spec(1, {}), spec(2, {}), spec(3, { stage: "accepted" })] }), "Specs")
    expect(working?.label).toBe("Specs, 2 open")
    expect(working?.html).not.toContain("is-asking")
    const waiting = iconOf(channelOf({ specs: [spec(1, {}), spec(2, { stage: "delivered", canJudge: true })] }), "Specs")
    expect(waiting?.label).toBe("Specs, 2 open, 1 waiting on you")
    expect(waiting?.html).toContain("is-asking")
    expect(waiting?.html).not.toContain("v2-icon-mark")
  })

  test("an icon carries one mark: trouble before unread, unread before working", () => {
    const at = (activity: Person["activity"]) => iconOf(channelOf({ people: [jow, agent("atlas"), agent("win", { activity })], directs: [{ with: "win", unread: 3, last: 0 }] }), "win")
    const busy = at({ state: "working" })
    expect(busy?.html).toContain("v2-icon-count")
    expect(markOf(busy?.html)).toBeUndefined()
    expect(busy?.label).toBe("win, Thinking, 3 unread")
    const stuck = at({ state: "idle", limit: "used up" })
    expect(stuck?.html).not.toContain("v2-icon-count")
    expect(markOf(stuck?.html)).toBe("trouble")
  })

  test("the orchestrator's chat is where a channel opens, so its icon is the current one there", () => {
    expect(iconOf(channelOf({}), "atlas")?.html).toContain('aria-current="page"')
  })
})
