import "~/i18n/en/shell-later"
import { afterEach, describe, expect, test } from "bun:test"
import type { ReactNode } from "react"
import { renderToStaticMarkup } from "react-dom/server"

import type { Channel, ChannelTile, JoinAsk, Person } from "~/model"
import { ActContext, AppContext, type Act, type Ctx } from "~/nav"
import { needsText } from "~/needs/needs"
import { Waiting } from "~/start/waiting"
import { flushHeld, heldKey, hold, undoHeld } from "~/v2/held"
import { askedTiles, letInStep } from "~/v2/parts"

const NOW = 1_800_000_000_000
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
const tile = (code: string, state: ChannelTile["state"]): ChannelTile => ({ code, title: code, state, unread: 0, needsYou: 0, last: NOW }) as ChannelTile
const jow: Person = { name: "jow", kind: "human", owner: true, you: true, presence: "online", lastSeen: NOW, joined: NOW, messages: 0 }

const channel = (more: Partial<Channel>): Channel =>
  ({
    code: "c",
    title: "c",
    youOwn: true,
    you: "jow",
    repos: [],
    rooms: [],
    directs: [],
    theirs: [],
    people: [jow],
    nicknames: new Map([["jow", "jow"]]),
    messages: [],
    tasks: [],
    taskGroups: [],
    asks: [],
    connection: "live",
    ...more,
  }) as unknown as Channel

const ctx = (calls: unknown[][]) =>
  ({
    app: { personas: [], channels: [], actions: { answerJoin: (...a: unknown[]) => calls.push(["answerJoin", ...a]), leaveChannel: (...a: unknown[]) => calls.push(["leaveChannel", ...a]) } },
    nav: {},
    go: () => {},
  }) as unknown as Ctx

const draw = (calls: unknown[][], node: () => ReactNode): string =>
  renderToStaticMarkup(
    <AppContext.Provider value={ctx(calls)}>
      <ActContext.Provider value={{ actions: {}, go: () => {}, toast: () => {} } as unknown as Act}>{node()}</ActContext.Provider>
    </AppContext.Provider>
  )

const sam: JoinAsk = { kind: "join", id: "j1", at: NOW - 60_000, name: "sam", who: "human", code: "205-318", check: "ready" }

const gate = (calls: unknown[][]): string => {
  const { m } = needsText(channel({ asks: [sam] }), () => {})
  return draw(calls, () => [...m.fields.values()].map((render, i) => <div key={i}>{render()}</div>))
}

afterEach(() => {
  undoHeld(heldKey("c", "j1"))
  undoHeld(heldKey("w", "leave"))
})

describe("a join request you sent stays in the sidebar until it's answered", () => {
  test("only requests still waiting are listed, not channels you're in or ones that are gone", () => {
    expect(askedTiles([tile("a", "member"), tile("b", "waiting"), tile("c", "gone")]).map((t) => t.code)).toEqual(["b"])
  })
})

describe("being let in is said once, the moment it happens", () => {
  test("a pending request is remembered, and its channel opening without the wait counts as being let in", () => {
    const first = letInStep(null, { code: "c", waiting: { code: "", since: NOW } })
    expect(first).toEqual({ asked: "c", joined: false })
    expect(letInStep(first.asked, { code: "c", waiting: undefined })).toEqual({ asked: null, joined: true })
  })

  test("leaving for another channel, a declined request or a channel you were already in says nothing", () => {
    expect(letInStep("c", { code: "d", waiting: undefined }).joined).toBe(false)
    expect(letInStep(null, { code: "c", waiting: { code: "", since: NOW, state: "declined" } })).toEqual({ asked: null, joined: false })
    expect(letInStep(null, { code: "c", waiting: undefined }).joined).toBe(false)
    expect(letInStep("c", null).joined).toBe(false)
  })
})

describe("letting someone in or turning them away waits behind Undo", () => {
  test("a held answer replaces the buttons with what is about to happen and an Undo, and sends nothing yet", async () => {
    const calls: unknown[][] = []
    const open = gate(calls)
    expect(open).toContain("Turn away")
    expect(open).toContain("It matches: let sam in")
    hold(heldKey("c", "j1"), "Letting sam in", () => calls.push(["sent"]), 20)
    const held = gate(calls)
    expect(held).toContain("Letting sam in")
    expect(held).toContain("Undo")
    expect(held).not.toContain("Turn away")
    expect(calls).toEqual([])
    undoHeld(heldKey("c", "j1"))
    await wait(40)
    expect(calls).toEqual([])
    expect(gate(calls)).toContain("Turn away")
  })
})

describe("the waiting screen", () => {
  const waiting = (code: string) => channel({ code: "w", title: "maya's channel", youOwn: false, waiting: { code, since: NOW, owner: "maya" } })

  test("once the code arrives it can be copied", () => {
    const html = draw([], () => <Waiting channel={waiting("205-318")} />)
    expect(html).toContain("205-318")
    expect(html).toContain("Copy code")
    expect(draw([], () => <Waiting channel={waiting("")} />)).not.toContain("Copy code")
  })

  test("cancelling the request waits behind Undo and leaves only when its time is up", async () => {
    const calls: unknown[][] = []
    hold(heldKey("w", "leave"), "Cancelling your request", () => calls.push(["left"]), 20)
    const html = draw(calls, () => <Waiting channel={waiting("205-318")} />)
    expect(html).toContain("Cancelling your request")
    expect(html).toContain("Undo")
    expect(html).not.toContain("Cancel request")
    flushHeld()
    expect(calls).toEqual([["left"]])
  })
})
