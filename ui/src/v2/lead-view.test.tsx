import "~/i18n/en/v2"
import { describe, expect, mock, test } from "bun:test"
import type { ReactNode } from "react"
import { renderToReadableStream } from "react-dom/server"

import { t } from "~/i18n/i18n"
import type { Channel, Message, Person } from "~/model"
import { ActContext, AppContext, type Act, type Ctx } from "~/nav"
import { mark, setStartCard } from "~/v2/first-ask"
import { coordinatorSeat } from "~/v2/parts"
import { wordsRaw, wrote } from "~/words"

void mock.module("~/chat/conversation", () => ({
  shows: () => true,
  useNames: () => new Map(),
  useTaskIds: () => new Set(),
  Conversation: ({
    channel,
    keep = () => true,
    deck,
    placeholder,
  }: {
    channel: Channel
    keep?: (m: Message) => boolean
    deck?: (draft: { text: string; lend: () => { back: () => boolean; gone: () => void } }) => ReactNode
    placeholder?: string
  }) => (
    <section>
      {channel.messages.filter(keep).map((m) => (
        <p key={m.seq}>{wordsRaw(m.text)}</p>
      ))}
      {deck?.({ text: "", lend: () => ({ back: () => false, gone: () => {} }) })}
      <textarea placeholder={placeholder} />
    </section>
  ),
}))
const { LeadView, OtherAgent } = await import("~/v2/shell")

const jow: Person = { name: "jow", kind: "human", owner: true, you: true, presence: "online", lastSeen: 1, joined: 1, messages: 0 }
const heron: Person = { ...jow, name: "calm-heron", kind: "agent", owner: false, you: false }

const channel = (more: Partial<Channel>): Channel => ({
  code: "c",
  title: "c",
  youOwn: true,
  you: "jow",
  repos: [],
  rooms: [],
  directs: [],
  theirs: [],
  people: [jow],
  nicknames: new Map(),
  messages: [],
  tasks: [],
  taskGroups: [],
  asks: [],
  connection: "live",
  ...more,
})

async function drawn(c: Channel, view: ReactNode = <LeadView channel={c} jump={null} />): Promise<string> {
  const stream = await renderToReadableStream(
    <AppContext.Provider value={{ app: { harnesses: [], actions: {} }, nav: { tab: "chat", where: { kind: "room", room: "general" }, visit: 0 }, go: () => {} } as unknown as Ctx}>
      <ActContext.Provider value={{ actions: {}, go: () => {}, toast: () => {} } as unknown as Act}>{view}</ActContext.Provider>
    </AppContext.Provider>
  )
  await stream.allReady
  return new Response(stream).text()
}

const PROMPT = t("v2.new.start.title").replace("'", "&#x27;")

describe("the start screen waits until the channel is known to have no coordinator", () => {
  test("a channel that is loading draws the loading state, with no start prompt", async () => {
    const html = await drawn(channel({ people: [], connection: "connecting", loading: true, rosterPending: true }))
    expect(html).toContain('role="status"')
    expect(html).not.toContain(PROMPT)
  })

  test("a live channel whose roster never came in keeps loading, with no start prompt", async () => {
    const html = await drawn(channel({ people: [], rosterPending: true }))
    expect(html).toContain('role="status"')
    expect(html).not.toContain(PROMPT)
  })

  test("a channel whose roster is in and names no coordinator can start one, behind or reconnecting too", async () => {
    expect(await drawn(channel({}))).toContain(PROMPT)
    expect(await drawn(channel({ behind: true }))).toContain(PROMPT)
    expect(await drawn(channel({ behind: true, connection: "reconnecting" }))).toContain(PROMPT)
  })

  test("a coordinator that is already known shows at once, loading or not", () => {
    const known = { lead: heron.name, people: [jow, heron] }
    expect(coordinatorSeat(channel({ ...known, connection: "connecting", loading: true }))).toEqual({ kind: "filled", who: heron })
    expect(coordinatorSeat(channel(known))).toEqual({ kind: "filled", who: heron })
  })
})

describe("an agent's chat says above the text box that the whole channel can read it", () => {
  const readers = (name: string) => `<p class="v2-readers">Everyone in the channel can read your messages with ${name}.</p>`
  const both = channel({ lead: heron.name, people: [jow, heron, { ...heron, name: "win" }], nicknames: new Map([["win", "Winnie"]]) })

  test("in the orchestrator's chat", async () => {
    expect(await drawn(both)).toContain(readers(heron.name))
  })

  test("in another agent's chat, by the name shown for it", async () => {
    const win = both.people.find((p) => p.name === "win")
    if (!win) throw new Error("win is missing")
    expect(await drawn(both, <OtherAgent channel={both} person={win} where={{ kind: "dm", with: "win" }} jump={null} />)).toContain(readers("Winnie"))
  })

  test("not where no agent is written to", async () => {
    expect(await drawn(channel({ people: [jow, heron], messages: [{ seq: 1, from: heron.name, at: 1, text: wrote("hi"), where: { kind: "room", room: "general" } }] }))).not.toContain("v2-readers")
  })
})

describe("a channel with messages opens on its chat, with or without a coordinator", () => {
  const general = { kind: "room", room: "general" } as const
  const messages = [{ seq: 1, from: heron.name, at: 1, text: wrote("the old plan"), where: general }]
  const old = { people: [jow, heron], messages }

  test("its owner reads the chat, can write, and gets the card to start a coordinator", async () => {
    const html = await drawn(channel(old))
    expect(html).toContain("the old plan")
    expect(html).toContain("<textarea")
    expect(html).toContain("v2-start-card")
    expect(html).not.toContain(PROMPT)
  })

  test("the form shows over the chat, an away card shows nothing, and a failed start brings the form back", async () => {
    const c = channel({ ...old, code: "cards" })
    setStartCard(c.code, "form")
    expect(await drawn(c)).toContain(PROMPT)
    setStartCard(c.code, "away")
    const away = await drawn(c)
    expect(away).toContain("the old plan")
    expect(away).not.toContain("v2-start")
    mark(c.code, { kind: "failed", why: "no folder" })
    expect(await drawn(c)).toContain("no folder")
    mark(c.code, null)
    setStartCard(c.code, "card")
    expect(await drawn(c)).toContain("v2-start-card")
  })

  test("another member reads the chat and can write, with no card", async () => {
    const html = await drawn(channel({ ...old, youOwn: false }))
    expect(html).toContain("the old plan")
    expect(html).toContain("<textarea")
    expect(html).not.toContain("v2-start-card")
  })

  test("while the coordinator starts, the chat stays and says so", async () => {
    const html = await drawn(channel({ ...old, starting: Date.now() }))
    expect(html).toContain("the old plan")
    expect(html).toContain("v2-first-pulse")
    expect(html).not.toContain("v2-start-card")
  })

  test("once there is a coordinator, what another agent posted is in that agent's chat", async () => {
    const lead: Person = { ...heron, name: "owl" }
    const led = { ...old, lead: lead.name, people: [jow, heron, lead] }
    expect(await drawn(channel(led))).toContain("the old plan")
    expect(await drawn(channel({ ...led, messages: [{ ...messages[0]!, aside: heron.name }] }))).not.toContain("the old plan")
  })
})
