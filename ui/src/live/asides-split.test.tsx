import "~/i18n/en/v2"

import { afterAll, afterEach, beforeAll, expect, spyOn, test } from "bun:test"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"

import type * as members from "@kiwi/channel/store.ts"
import * as channels from "@kiwi/channel/use-channel.ts"
import { markSeenIn, seenIn } from "@kiwi/app/threads.ts"
import type { Message as Wire } from "@kiwi/core/protocol.ts"
import { dmPlace, fold, placeKey, type Roster } from "@kiwi/core/state.ts"
import { unreadIn } from "~/chat/conversation"
import { makeActions } from "~/live/actions"
import { OpenMember } from "~/live/channel"
import { openedChannel } from "~/live/store"
import type { Where } from "~/model"

const NOW = 1_800_000_000_000
const general: Where = { kind: "room", room: "general" }
const everyone: Roster = [
  { name: "jow", pk: "pk-jow", owner: true, at: 0, active: true, kind: "human" },
  { name: "owl", pk: "pk-owl", owner: false, at: 0, active: true, kind: "agent", role: "lead" },
  { name: "win", pk: "pk-win", owner: false, at: 0, active: true, kind: "agent" },
]
const said = (seq: number, from = "win"): Wire => ({ v: 1, id: `w${seq}`, seq, from, pk: `pk-${from}`, sigOk: true, kind: "msg", body: `said ${seq}`, ts: NOW + seq, rts: NOW + seq }) as Wire
const direct = (seq: number): Wire => ({ ...said(seq), to: ["jow"], dm: true }) as Wire
const leads = (seq: number, member: string, lead: boolean): Wire =>
  ({ ...said(seq, "jow"), kind: "event", body: "", ev: { op: "scope.set", member, pk: `pk-${member}`, scopes: null, lead, wasLead: !lead } }) as Wire
const takesOver = (seq: number, member: string): Wire[] => [leads(seq, member === "win" ? "owl" : "win", false), leads(seq + 1, member, true)]
const winChat: Where = { kind: "dm", with: "win" }

interface Now {
  messages: Wire[]
  lead: string | null
  caughtUp?: boolean
  roster?: Roster
}

function handleOf({ messages, lead, caughtUp = true, roster = everyone }: Now): channels.ChannelHandle {
  const none = async () => {}
  const state = { ...fold(messages, roster, NOW), lead }
  return {
    ch: { syncMarks: () => new Promise(() => {}) },
    connection: "live",
    gone: null,
    messages,
    reach: [],
    roster,
    rosterIn: true,
    state,
    online: new Map(),
    asleep: [],
    answered: true,
    isOwner: false,
    requests: [],
    send: async () => 0,
    refreshRequests: none,
    refreshRoster: none,
    head: messages.at(-1)?.seq ?? 0,
    marks: new Map(),
    pkOf: (name: string) => `pk-${name}`,
    foldFrom: () => state,
    snapshotTooBig: false,
    github: null,
    ready: true,
    caughtUp,
    older: {},
    docLines: {},
    keepDocLines: () => {},
  } as unknown as channels.ChannelHandle
}

const container = () => ({
  nodeType: 1,
  tagName: "DIV",
  nodeName: "DIV",
  namespaceURI: "http://www.w3.org/1999/xhtml",
  addEventListener() {},
  removeEventListener() {},
  ownerDocument: { addEventListener() {}, removeEventListener() {}, defaultView: { HTMLIFrameElement: class {}, document: { activeElement: null } } },
})

const GLOBALS = ["window", "document", "localStorage", "location", "IS_REACT_ACT_ENVIRONMENT"] as const
const saved = GLOBALS.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
const kept = new Map<string, string>()
const set = (name: (typeof GLOBALS)[number], value: unknown) => Object.defineProperty(globalThis, name, { configurable: true, writable: true, value })
let root: Root | null = null
let spy: { mockRestore: () => void } | null = null

beforeAll(() => {
  set("localStorage", {
    length: 0,
    key: () => null,
    getItem: (k: string) => kept.get(k) ?? null,
    setItem: (k: string, v: string) => void kept.set(k, v),
    removeItem: (k: string) => void kept.delete(k),
  })
  set("window", globalThis)
  set("document", { hidden: false, documentElement: { dataset: {} }, addEventListener() {}, removeEventListener() {} })
  set("location", { search: "?v2=1" })
  set("IS_REACT_ACT_ENVIRONMENT", true)
})

afterEach(async () => {
  await act(async () => root?.unmount())
  spy?.mockRestore()
  root = null
})

afterAll(() => {
  for (const [name, was] of saved) {
    if (was) Object.defineProperty(globalThis, name, was)
    else Reflect.deleteProperty(globalThis, name)
  }
})

async function opened(room: string, first: Now) {
  const member = { code: "kiwi", identity: { name: "jow", pk: "pk-jow" }, access: { roomId: room }, at: 0 } as unknown as members.StoredMember
  let handle = handleOf(first)
  spy = spyOn(channels, "useChannel").mockImplementation(() => handle)
  root = createRoot(container() as unknown as HTMLElement)
  const show = (where: Where | null) => act(async () => root?.render(<OpenMember member={member} view={{ where, task: null, thread: null }} />))
  await show(null)
  return {
    show,
    now: async (next: Now, where: Where | null) => {
      handle = handleOf(next)
      await show(where)
    },
    win: () => openedChannel("kiwi")?.directs.find((d) => d.with === "win"),
    one: () => {
      const channel = openedChannel("kiwi")
      if (!channel) return undefined
      const fresh = unreadIn(channel, general, null)
      return { unread: channel.rooms.find((r) => r.id === "general")?.unread, fresh: channel.messages.filter(fresh).map((m) => m.seq) }
    },
  }
}

test("what was read together before the channel had an orchestrator isn't new in the agent's chat afterwards", async () => {
  markSeenIn("split-first", { main: 10 })
  const read = [said(10), said(20)]
  const ch = await opened("split-first", { messages: read, lead: null })
  expect(ch.win()).toBeUndefined()
  await ch.show(general)
  await ch.now({ messages: read, lead: "owl" }, general)
  expect(ch.win()).toMatchObject({ unread: 0, asideSeen: 20 })
  await ch.now({ messages: [...read, said(30)], lead: "owl" }, general)
  expect(ch.win()).toMatchObject({ unread: 1, asideSeen: 20 })
})

test("the general mark that moves before the orchestrator is known doesn't take an agent's unread post along", async () => {
  const log = [said(10), said(20), said(30, "owl")]
  markSeenIn("split-late-lead", { main: 10 })
  const early = await opened("split-late-lead", { messages: log, lead: null, caughtUp: false })
  await early.show(general)
  await early.now({ messages: log, lead: "owl" }, general)
  expect(early.win()).toMatchObject({ unread: 1, asideSeen: 10 })
})

test("the general mark of another device that comes in before the first split doesn't take an agent's unread post along", async () => {
  const log = [said(10), said(20), said(30, "owl")]
  markSeenIn("split-synced", { main: 10 })
  const ch = await opened("split-synced", { messages: log, lead: null, caughtUp: false })
  await act(async () => markSeenIn("split-synced", { main: 30 }))
  await ch.now({ messages: log, lead: "owl" }, null)
  expect(ch.win()).toMatchObject({ unread: 1, asideSeen: 10 })
})

async function withUnread(room: string) {
  markSeenIn(room, { main: 10 })
  const log = [said(10), said(20), said(30, "owl")]
  const ch = await opened(room, { messages: log, lead: "owl" })
  await ch.show(general)
  expect(ch.win()).toMatchObject({ unread: 1, asideSeen: 10 })
  return { ...ch, log }
}

test("a moment without an orchestrator while the channel loads doesn't mark an agent's post as read", async () => {
  const ch = await withUnread("split-loads")
  await ch.now({ messages: ch.log, lead: null, caughtUp: false }, general)
  await ch.now({ messages: ch.log, lead: "owl" }, general)
  expect(ch.win()).toMatchObject({ unread: 1, asideSeen: 10 })
})

test("an agent's post stays unread when the orchestrator leaves and nobody opens the one chat", async () => {
  const ch = await withUnread("split-elsewhere")
  await ch.show(null)
  await ch.now({ messages: ch.log, lead: null }, null)
  expect(ch.one()).toEqual({ unread: 1, fresh: [20] })
  await ch.now({ messages: ch.log, lead: null }, { kind: "dm", with: "owl" })
  expect(ch.one()).toEqual({ unread: 1, fresh: [20] })
  await ch.now({ messages: ch.log, lead: "owl" }, null)
  expect(ch.win()).toMatchObject({ unread: 1, asideSeen: 10 })
})

test("an agent's post is read once the one chat was open without an orchestrator, also when nothing new came", async () => {
  const ch = await withUnread("split-together")
  await ch.now({ messages: ch.log, lead: null }, null)
  expect(ch.one()).toEqual({ unread: 1, fresh: [20] })
  await ch.show(general)
  expect(ch.one()).toEqual({ unread: 0, fresh: [] })
  await ch.now({ messages: ch.log, lead: "owl" }, general)
  expect(ch.win()).toMatchObject({ unread: 0, asideSeen: 30 })
})

test("a newer direct message read without an orchestrator doesn't take an agent's unread post along", async () => {
  const ch = await withUnread("split-direct")
  const log = [...ch.log, direct(40)]
  await ch.now({ messages: log, lead: null }, null)
  expect(ch.win()?.unread).toBe(1)
  await ch.show(winChat)
  expect(ch.win()?.unread).toBe(0)
  expect(ch.one()).toEqual({ unread: 1, fresh: [20] })
  await ch.now({ messages: log, lead: "owl" }, null)
  expect(ch.win()).toMatchObject({ unread: 1, asideSeen: 10 })
})

test("a post read in the agent's own chat isn't new again in the one chat, and later ones are", async () => {
  markSeenIn("split-read", { main: 10 })
  const log = [said(10), said(20), said(30, "owl")]
  const ch = await opened("split-read", { messages: log, lead: "owl" })
  await ch.show(winChat)
  expect(ch.win()).toMatchObject({ unread: 0, asideSeen: 20 })
  await ch.now({ messages: log, lead: null }, null)
  expect(ch.one()).toEqual({ unread: 1, fresh: [30] })
  await ch.now({ messages: [...log, said(50)], lead: null }, null)
  expect(ch.one()).toEqual({ unread: 2, fresh: [30, 50] })
  await ch.show(general)
  expect(ch.one()).toEqual({ unread: 0, fresh: [] })
})

test("what was read in an agent's chat before its posts had a mark of their own stays read", async () => {
  kept.set("kiwi:asides-from:split-before", "10")
  markSeenIn("split-before", { main: 30, [placeKey(dmPlace("jow", "win"))]: 20 })
  const log = [said(10), said(20), said(30, "owl")]
  const ch = await opened("split-before", { messages: log, lead: "owl" })
  expect(ch.win()).toMatchObject({ unread: 0, asideSeen: 20 })
  await ch.now({ messages: [...log, said(40)], lead: "owl" }, null)
  expect(ch.win()).toMatchObject({ unread: 1, asideSeen: 20 })
})

test("a direct message read before the posts had marks of their own doesn't pass for a post that was shown", async () => {
  kept.set("kiwi:asides-from:split-direct-before", "10")
  markSeenIn("split-direct-before", { main: 30, [placeKey(dmPlace("jow", "win"))]: 40 })
  const log = [said(10), said(20), said(30, "owl"), direct(40)]
  const ch = await opened("split-direct-before", { messages: log, lead: null })
  expect(ch.one()).toEqual({ unread: 1, fresh: [20] })
  await ch.now({ messages: log, lead: "owl" }, null)
  expect(ch.win()).toMatchObject({ unread: 1, asideSeen: 10 })
})

test("the orchestrator's chat read while the channel still loads doesn't take an agent's post along", async () => {
  markSeenIn("split-early", { main: 10 })
  const log = [said(10), said(20), said(30, "owl")]
  const ch = await opened("split-early", { messages: log, lead: "owl", caughtUp: false })
  await ch.show(general)
  await ch.now({ messages: log, lead: "owl" }, general)
  expect(ch.win()).toMatchObject({ unread: 1, asideSeen: 10 })
})

test("in a channel that never had an orchestrator, a post read on another device is read here too", async () => {
  markSeenIn("split-never", { main: 10 })
  const now = { messages: [said(10), said(20)], lead: null, roster: everyone.map((r) => ({ name: r.name, pk: r.pk, owner: r.owner, at: r.at, active: r.active, kind: r.kind })) }
  const ch = await opened("split-never", now)
  expect(ch.one()).toEqual({ unread: 1, fresh: [20] })
  await act(async () => markSeenIn("split-never", { main: 20 }))
  expect(ch.one()).toEqual({ unread: 0, fresh: [] })
})

test("a new device tells the others nothing about agents' posts it never showed, and takes over which ones are unread", async () => {
  const log = [said(10), said(20), said(30, "owl")]
  const ch = await opened("split-new-device", { messages: log, lead: "owl" })
  await ch.show(general)
  await act(async () => markSeenIn("split-new-device", { main: 30, "aside:win": 10 }))
  expect(seenIn("split-new-device")).toMatchObject({ main: 30, "aside:win": 10 })
  expect(ch.win()).toMatchObject({ unread: 1, asideSeen: 10 })
  await ch.now({ messages: log, lead: null }, null)
  expect(ch.one()).toEqual({ unread: 1, fresh: [20] })
  await ch.show(general)
  expect(ch.one()).toEqual({ unread: 0, fresh: [] })
  await ch.now({ messages: log, lead: "owl" }, null)
  expect(ch.win()?.unread).toBe(0)
})

test("reading the one chat where only its newest part is loaded says nothing to other devices about an agent's older post", async () => {
  markSeenIn("split-tail", { main: 10, "aside:win": 10 })
  const ch = await opened("split-tail", { messages: [said(8000, "jow"), said(9000, "owl")], lead: null })
  await ch.show(general)
  expect(seenIn("split-tail")).toMatchObject({ main: 9000, "aside:win": 10 })
})

test("an unread post of the agent that takes over as orchestrator stays unread until the chat is opened", async () => {
  const ch = await withUnread("split-handover")
  await ch.show(null)
  const log = [...ch.log, ...takesOver(40, "win")]
  await ch.now({ messages: log, lead: "win" }, null)
  expect(ch.one()).toEqual({ unread: 1, fresh: [20] })
  await ch.show(general)
  expect(ch.one()).toEqual({ unread: 0, fresh: [] })
  await ch.now({ messages: [...log, ...takesOver(50, "owl"), said(60, "owl")], lead: "owl" }, null)
  expect(ch.win()).toMatchObject({ unread: 0 })
  expect(ch.one()).toEqual({ unread: 1, fresh: [60] })
})

test.each(["open", "menu"])("reading the orchestrator's chat (%s) where its earlier posts aren't loaded says nothing to other devices about them", async (way) => {
  const room = `split-lead-tail-${way}`
  markSeenIn(room, { main: 10, "aside:win": 10 })
  const ch = await opened(room, { messages: [...takesOver(8000, "win"), said(9000, "jow"), said(9010), direct(9020)], lead: "win" })
  if (way === "open") {
    await ch.show(general)
    await ch.show(winChat)
  } else {
    await act(async () => makeActions().markRead("kiwi", general))
    await act(async () => makeActions().markRead("kiwi", winChat))
  }
  expect(seenIn(room)).toMatchObject({ main: 9010, "aside:win": 10 })
})

test("marking the one chat as read from the menu clears an agent's skipped post too", async () => {
  const ch = await withUnread("split-menu")
  await ch.now({ messages: ch.log, lead: null }, null)
  expect(ch.one()).toEqual({ unread: 1, fresh: [20] })
  await act(async () => makeActions().markRead("kiwi", general))
  expect(ch.one()).toEqual({ unread: 0, fresh: [] })
})
