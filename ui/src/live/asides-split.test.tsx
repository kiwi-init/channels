import "~/i18n/en/v2"

import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"

import type * as members from "@kiwi/channel/store.ts"
import * as channels from "@kiwi/channel/use-channel.ts"
import { readerOf } from "@kiwi/channel/reader.ts"
import { noteOpened, noteUnopened } from "@kiwi/channel/unopened.ts"
import { asideKey, markSeenIn, READ_FLOOR, seenIn, shownKey, shownMark } from "@kiwi/app/threads.ts"
import type { Message as Wire } from "@kiwi/core/protocol.ts"
import { dmPlace, fold, placeKey, type Roster } from "@kiwi/core/state.ts"
import { unreadIn } from "~/chat/conversation"
import { makeActions } from "~/live/actions"
import { asideIn, writtenAside } from "~/live/aside"
import { OpenMember } from "~/live/channel"
import { isGeneral, lastIn, marksOf, vouchedFor } from "~/live/seen-place"
import { openedChannel } from "~/live/store"
import type { Where } from "~/model"

const NOW = 1_800_000_000_000
const jow = (room: string) => readerOf(room, "pk-jow")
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
  asks?: Wire[]
  holes?: number[]
}

const withoutGaps = (list: readonly Wire[], holes: readonly number[]): Wire[] =>
  list.flatMap((m, i) => {
    const from = (list[i - 1]?.seq ?? m.seq - 1) + 1
    const missing = Array.from({ length: m.seq - from }, (_, n) => from + n).filter((seq) => !holes.includes(seq))
    return [...missing.map((seq) => said(seq, "jow")), m]
  })

function handleOf({ messages: list, lead, caughtUp = true, roster = everyone, asks = [], holes = [] }: Now): channels.ChannelHandle {
  const messages = withoutGaps(list, holes)
  const none = async () => {}
  const state = { ...fold([...asks, ...messages], roster, NOW), lead }
  return {
    ch: { pk: "pk-jow", syncMarks: () => new Promise(() => {}) },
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
  const show = (where: Where | null, thread: number | null = null) => act(async () => root?.render(<OpenMember member={member} view={{ where, task: null, thread }} />))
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
  markSeenIn(jow("split-first"), { main: 10 })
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
  markSeenIn(jow("split-late-lead"), { main: 10 })
  const early = await opened("split-late-lead", { messages: log, lead: null, caughtUp: false })
  await early.show(general)
  await early.now({ messages: log, lead: "owl" }, general)
  expect(early.win()).toMatchObject({ unread: 1, asideSeen: 10 })
})

test("the general mark of another device that comes in before the first split doesn't take an agent's unread post along", async () => {
  const log = [said(10), said(20), said(30, "owl")]
  markSeenIn(jow("split-synced"), { main: 10 })
  const ch = await opened("split-synced", { messages: log, lead: null, caughtUp: false })
  await act(async () => markSeenIn(jow("split-synced"), { main: 30 }))
  await ch.now({ messages: log, lead: "owl" }, null)
  expect(ch.win()).toMatchObject({ unread: 1, asideSeen: 10 })
})

async function withUnread(room: string) {
  markSeenIn(jow(room), { main: 10 })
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
  markSeenIn(jow("split-read"), { main: 10 })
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
  markSeenIn(jow("split-before"), { main: 30, [placeKey(dmPlace("jow", "win"))]: 20 })
  const log = [said(10), said(20), said(30, "owl")]
  const ch = await opened("split-before", { messages: log, lead: "owl" })
  expect(ch.win()).toMatchObject({ unread: 0, asideSeen: 20 })
  await ch.now({ messages: [...log, said(40)], lead: "owl" }, null)
  expect(ch.win()).toMatchObject({ unread: 1, asideSeen: 20 })
})

test("a direct message read before the posts had marks of their own doesn't pass for a post that was shown", async () => {
  kept.set("kiwi:asides-from:split-direct-before", "10")
  markSeenIn(jow("split-direct-before"), { main: 30, [placeKey(dmPlace("jow", "win"))]: 40 })
  const log = [said(10), said(20), said(30, "owl"), direct(40)]
  const ch = await opened("split-direct-before", { messages: log, lead: null })
  expect(ch.one()).toEqual({ unread: 1, fresh: [20] })
  await ch.now({ messages: log, lead: "owl" }, null)
  expect(ch.win()).toMatchObject({ unread: 1, asideSeen: 10 })
})

test("the orchestrator's chat read while the channel still loads doesn't take an agent's post along", async () => {
  markSeenIn(jow("split-early"), { main: 10 })
  const log = [said(10), said(20), said(30, "owl")]
  const ch = await opened("split-early", { messages: log, lead: "owl", caughtUp: false })
  await ch.show(general)
  await ch.now({ messages: log, lead: "owl" }, general)
  expect(ch.win()).toMatchObject({ unread: 1, asideSeen: 10 })
})

test("in a channel that never had an orchestrator, a post read on another device is read here too", async () => {
  markSeenIn(jow("split-never"), { main: 10 })
  const now = { messages: [said(10), said(20)], lead: null, roster: everyone.map((r) => ({ name: r.name, pk: r.pk, owner: r.owner, at: r.at, active: r.active, kind: r.kind })) }
  const ch = await opened("split-never", now)
  expect(ch.one()).toEqual({ unread: 1, fresh: [20] })
  await act(async () => markSeenIn(jow("split-never"), { main: 20 }))
  expect(ch.one()).toEqual({ unread: 0, fresh: [] })
})

test("a new device tells the others nothing about agents' posts it never showed, and takes over which ones are unread", async () => {
  const log = [said(10), said(20), said(30, "owl")]
  const ch = await opened("split-new-device", { messages: log, lead: "owl" })
  await ch.show(general)
  await act(async () => markSeenIn(jow("split-new-device"), { main: 30, "aside:win": 10 }))
  expect(seenIn(jow("split-new-device"))).toMatchObject({ main: 30, "aside:win": 10 })
  expect(ch.win()).toMatchObject({ unread: 1, asideSeen: 10 })
  await ch.now({ messages: log, lead: null }, null)
  expect(ch.one()).toEqual({ unread: 1, fresh: [20] })
  await ch.show(general)
  expect(ch.one()).toEqual({ unread: 0, fresh: [] })
  await ch.now({ messages: log, lead: "owl" }, null)
  expect(ch.win()?.unread).toBe(0)
})

test("reading the one chat where only its newest part is loaded says nothing to other devices about an agent's older post", async () => {
  markSeenIn(jow("split-tail"), { main: 10, "aside:win": 10 })
  const ch = await opened("split-tail", { messages: [said(8000, "jow"), said(9000, "owl")], lead: null })
  await ch.show(general)
  expect(seenIn(jow("split-tail"))).toMatchObject({ main: 9000, "aside:win": 10 })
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

test.each(["open", "menu"])("what an agent wrote as orchestrator and nobody saw stays unread when its own chat is read (%s) and its role is taken away then", async (way) => {
  const room = `split-role-gone-${way}`
  markSeenIn(jow(room), { main: 5 })
  const event = (seq: number, ev: Wire["ev"]): Wire => ({ ...said(seq, "jow"), kind: "event", body: "", ev }) as Wire
  const log = [said(10, "owl"), event(15, { op: "lead.standby", name: "win", on: true }), event(20, { op: "lead.duty", to: "win", from: 0 }), said(30, "owl")]
  const owl = () => openedChannel("kiwi")?.directs.find((d) => d.with === "owl")
  const ch = await opened(room, { messages: log, lead: "win" })
  expect(ch.one()).toEqual({ unread: 1, fresh: [10] })
  expect(owl()?.unread).toBe(1)
  if (way === "open") await ch.show({ kind: "dm", with: "owl" })
  else await act(async () => makeActions().markRead("kiwi", { kind: "dm", with: "owl" }))
  expect(ch.one()).toEqual({ unread: 1, fresh: [10] })
  await ch.now({ messages: [...log, event(40, { op: "role.set", member: "owl", role: null })], lead: "win" }, null)
  expect((ch.one()?.unread ?? 0) + (owl()?.unread ?? 0)).toBe(1)
  await ch.show(general)
  await ch.show({ kind: "dm", with: "owl" })
  expect([ch.one()?.unread, owl()?.unread]).toEqual([0, 0])
})

const event = (seq: number, ev: Wire["ev"]): Wire => ({ ...said(seq, "jow"), kind: "event", body: "", ev }) as Wire
const owlChat: Where = { kind: "dm", with: "owl" }
const owl = () => openedChannel("kiwi")?.directs.find((d) => d.with === "owl")
const handed = [event(20, { op: "lead.standby", name: "win", on: true }), event(21, { op: "lead.duty", to: "win", from: 0 }), said(30, "owl")]
const roleGone = event(40, { op: "role.set", member: "owl", role: null })

test.each(["open", "menu"])(
  "an agent's chat read (%s) where only the end is loaded tells other devices only that part, so an older unread post of the former orchestrator stays unread",
  async (way) => {
    const room = `split-end-only-${way}`
    markSeenIn(jow(room), { main: 5 })
    const ch = await opened(room, { messages: handed, lead: "win" })
    expect(owl()?.unread).toBe(1)
    if (way === "open") await ch.show(owlChat)
    else await act(async () => makeActions().markRead("kiwi", owlChat))
    expect(owl()).toMatchObject({ unread: 0, asideSeen: 30 })
    expect(seenIn(jow(room))["aside:owl"]).toBeUndefined()
    await ch.now({ messages: [...handed, roleGone, said(50, "owl")], lead: "win" }, null)
    expect(owl()).toMatchObject({ unread: 1, asideSeen: 30 })
    await ch.now({ messages: [said(10, "owl"), ...handed, roleGone, said(50, "owl")], lead: "win" }, null)
    expect(owl()?.unread).toBe(2)
    await ch.show(owlChat)
    expect(owl()?.unread).toBe(0)
  }
)

const directly = { ...direct(35), from: "owl", pk: "pk-owl" } as Wire

test.each([
  ["open", handed, []],
  ["menu", handed, []],
  ["open", [...handed, directly], []],
  ["open", handed, [said(5)]],
  ["menu", handed, [said(5)]],
  ["open", [...handed, directly], [said(5)]],
])("after a restart with the whole history, an older unread post of the former orchestrator is unread on both devices (%s)", async (way, end, start) => {
  const [here, there] = [`split-restart-here-${way}-${end.length}-${start.length}`, `split-restart-there-${way}-${end.length}-${start.length}`]
  for (const room of [here, there]) {
    kept.set(`kiwi:asides-from:${room}`, "5")
    markSeenIn(jow(room), { main: 5 })
  }
  const ch = await opened(there, { messages: end, lead: "win" })
  if (way === "open") await ch.show(owlChat)
  else await act(async () => makeActions().markRead("kiwi", owlChat))
  expect(owl()?.unread).toBe(0)
  markSeenIn(jow(here), { ...seenIn(jow(there)) })
  for (const room of [here, there]) {
    await act(async () => root?.unmount())
    spy?.mockRestore()
    await opened(room, { messages: [...start, said(10, "owl"), ...end, roleGone], lead: "win" })
    expect(owl()).toMatchObject({ unread: 1, asideSeen: 5 })
  }
})

test("a direct message read doesn't pass for the agent's posts, and its mark still goes to the other devices", async () => {
  const room = "split-direct-mark"
  markSeenIn(jow(room), { main: 5 })
  const ch = await opened(room, { messages: [handed[0], handed[1], directly, said(36, "owl")].flatMap((m) => m ?? []), lead: "win" })
  await ch.show(owlChat)
  expect(owl()).toMatchObject({ unread: 0, seen: 35, asideSeen: 36 })
  expect(seenIn(jow(room))).toEqual({ main: 5, [placeKey(dmPlace("jow", "owl"))]: 35, [shownKey("owl")]: shownMark({ from: 20, upTo: 36 }) })
})

test("once the orchestrator's chat was read too, what is read in an agent's chat is told to the other devices", async () => {
  const room = "split-end-told"
  markSeenIn(jow(room), { main: 5 })
  const messages = [...handed, said(35)]
  const ch = await opened(room, { messages, lead: "win" })
  await ch.show(owlChat)
  expect(seenIn(jow(room))["aside:owl"]).toBeUndefined()
  await ch.show(general)
  await ch.show(owlChat)
  expect(seenIn(jow(room))).toMatchObject({ main: 35, "aside:owl": 30 })
})

test.each(["open", "menu"])("an agent's chat read (%s) on a device with only the end of the history is read on the other device too, and what comes in later before it is unread", async (way) => {
  const [phone, laptop] = [`split-part-phone-${way}`, `split-part-laptop-${way}`]
  for (const room of [phone, laptop]) markSeenIn(jow(room), { main: 5 })
  const ch = await opened(phone, { messages: handed, lead: "win" })
  if (way === "open") await ch.show(owlChat)
  else await act(async () => makeActions().markRead("kiwi", owlChat))
  await act(async () => root?.unmount())
  spy?.mockRestore()
  const other = await opened(laptop, { messages: [said(10, "owl"), ...handed], lead: "win" })
  expect([owl()?.unread, other.one()]).toEqual([1, { unread: 1, fresh: [10] }])
  await act(async () => markSeenIn(jow(laptop), { ...seenIn(jow(phone)) }))
  expect([owl()?.unread, other.one()]).toEqual([0, { unread: 1, fresh: [10] }])
  await other.now({ messages: [said(10, "owl"), ...handed, roleGone], lead: "win" }, null)
  expect(owl()?.unread).toBe(1)
})

test("a post of the agent that loads only after the shown part was told is unread, and what was shown stays read", async () => {
  const [phone, laptop] = ["split-late-phone", "split-late-laptop"]
  for (const room of [phone, laptop]) markSeenIn(jow(room), { main: 5 })
  const roster: Roster = everyone.map((r) => ({ ...r, role: r.name === "win" ? "lead" : undefined }))
  const end = [said(30, "owl")]
  const ch = await opened(phone, { messages: end, lead: "win", roster })
  expect(owl()?.unread).toBe(1)
  await ch.show(owlChat)
  await act(async () => root?.unmount())
  spy?.mockRestore()
  const other = await opened(laptop, { messages: end, lead: "win", roster })
  await act(async () => markSeenIn(jow(laptop), { ...seenIn(jow(phone)) }))
  expect(owl()?.unread).toBe(0)
  await other.now({ messages: [said(15, "owl"), ...end], lead: "win", roster }, null)
  expect(owl()).toMatchObject({ unread: 1, asideSeen: 5 })
  await other.show(owlChat)
  expect(owl()?.unread).toBe(0)
})

async function readPast(room: string, first: Now, where: Where, whole: Now) {
  noteUnopened(jow(room), first.holes ?? [])
  const ch = await opened(room, first)
  await ch.show(where)
  await ch.show(null)
  noteOpened(jow(room), first.holes ?? [])
  await ch.now(whole, null)
  return ch
}

test.each([null, "owl"])("a message that couldn't be opened while its chat was read is unread once it can be (orchestrator: %s)", async (lead) => {
  const room = `split-late-${lead}`
  markSeenIn(jow(room), { main: 10 })
  const whole = { messages: [said(10, "owl"), said(20, "owl"), said(30, "owl")], lead }
  const ch = await readPast(room, { messages: [said(10, "owl"), said(30, "owl")], lead, holes: [20] }, general, whole)
  expect(ch.one()?.unread).toBe(1)
  await ch.show(general)
  await ch.show(null)
  expect(ch.one()?.unread).toBe(0)
})

test("the same in a direct chat, and reading another chat leaves it unread", async () => {
  const room = "split-late-direct"
  markSeenIn(jow(room), { main: 40, [placeKey(dmPlace("jow", "win"))]: 10 })
  const whole = { messages: [direct(10), direct(20), direct(30), said(40, "owl")], lead: null }
  const ch = await readPast(room, { ...whole, messages: [direct(10), direct(30), said(40, "owl")], holes: [20] }, winChat, whole)
  expect(ch.win()?.unread).toBe(1)
  await ch.show(general)
  expect(ch.win()?.unread).toBe(1)
  await ch.show(winChat)
  expect(ch.win()?.unread).toBe(0)
})

test("a reply that opens late is unread in its thread until the thread is shown, also when the room was", async () => {
  const room = "split-late-thread"
  markSeenIn(jow(room), { main: 10 })
  const reply = (seq: number) => ({ ...said(seq, "owl"), re: [10] }) as Wire
  const first = { messages: [said(10, "jow"), reply(30)], lead: null, holes: [20] }
  const whole = { messages: [said(10, "jow"), reply(20), reply(30)], lead: null }
  noteUnopened(jow(room), [20])
  const ch = await opened(room, first)
  const thread = () => openedChannel("kiwi")?.threads.find((x) => x.root === 10)?.unread
  await ch.show(general, 10)
  await ch.show(null)
  expect(thread()).toBe(0)
  noteOpened(jow(room), [20])
  await ch.now(whole, null)
  expect(thread()).toBe(1)
  await ch.show(general)
  expect(thread()).toBe(1)
  await ch.show(general, 10)
  expect(thread()).toBe(0)
})

test("a deleted one has no badge", async () => {
  const room = "split-late-deleted"
  markSeenIn(jow(room), { main: 10 })
  const deletes = { ...said(30, "owl"), kind: "event", body: "", ev: { op: "msg.delete", seq: 20 } } as Wire
  const messages = [said(10, "owl"), said(20, "owl"), deletes, said(40, "owl")]
  const ch = await readPast(room, { messages: [said(10, "owl"), said(40, "owl")], lead: null, holes: [20] }, general, { messages, lead: null })
  expect(ch.one()?.unread).toBe(0)
})

test("a deleted one has no badge above the mark of its own chat either, in a direct chat and in a room", async () => {
  const room = "split-late-deleted-above"
  markSeenIn(jow(room), { main: 10, [placeKey(dmPlace("jow", "win"))]: 10 })
  const deletes = (seq: number, gone: number) => ({ ...said(seq, "win"), kind: "event", body: "", ev: { op: "msg.delete", seq: gone } }) as Wire
  const ch = await opened(room, { messages: [said(10, "win"), direct(20), said(21, "win"), deletes(22, 20), deletes(23, 21), said(30, "jow")], lead: null })
  expect([ch.win()?.unread ?? 0, ch.one()?.unread]).toEqual([0, 0])
})

test.each(["here, before the message opens", "on another device"])("Mark all as read clears it when it was pressed %s", async (at) => {
  const room = `split-late-all-${at}`
  markSeenIn(jow(room), { main: 10 })
  noteUnopened(jow(room), [20])
  const first = { messages: [said(10, "owl"), said(30, "owl")], lead: null, holes: [20] }
  const ch = await opened(room, first)
  await ch.show(general)
  if (at === "on another device") await act(async () => markSeenIn(jow(room), { [READ_FLOOR]: 30 }))
  else await act(async () => makeActions().markChannelRead("kiwi"))
  noteOpened(jow(room), [20])
  await ch.now({ messages: [said(10, "owl"), said(20, "owl"), said(30, "owl")], lead: null }, null)
  expect(ch.one()?.unread).toBe(0)
})

test("one that opened before anything was read here follows the mark of another device", async () => {
  const room = "split-late-opened"
  markSeenIn(jow(room), { main: 10 })
  noteUnopened(jow(room), [20])
  noteOpened(jow(room), [20])
  const ch = await opened(room, { messages: [said(10, "owl"), said(20, "owl"), said(30, "owl")], lead: null })
  await act(async () => markSeenIn(jow(room), { main: 30 }))
  expect(ch.one()?.unread).toBe(0)
})

test("5,000 that couldn't be opened are all unread once they can be, and one look at the chat clears them", async () => {
  const room = "split-late-many"
  markSeenIn(jow(room), { main: 10 })
  const many = Array.from({ length: 5_000 }, (_, i) => 11 + i)
  const whole = { messages: [said(10, "owl"), ...many.map((seq) => said(seq, "owl")), said(5_011, "owl")], lead: null }
  const ch = await readPast(room, { messages: [said(10, "owl"), said(5_011, "owl")], lead: null, holes: many }, general, whole)
  expect(ch.one()?.unread).toBe(5_000)
  await ch.show(general)
  expect(ch.one()?.unread).toBe(0)
})

const question = (seq: number, from: string): Wire => ({ ...said(seq, from), kind: "ask", to: ["jow"] }) as Wire
const roled: Roster = everyone.map((r) => ({ ...r, role: r.name === "win" ? "lead" : undefined }))

async function onPhoneAndLaptop(name: string, phone: Now, laptop: Now, read: (ch: Awaited<ReturnType<typeof opened>>) => Promise<void> = (ch) => ch.show(owlChat)) {
  const [here, there] = [`split-${name}-phone`, `split-${name}-laptop`]
  for (const room of [here, there]) markSeenIn(jow(room), { main: 5 })
  await read(await opened(here, phone))
  const onPhone = owl()?.unread
  await act(async () => root?.unmount())
  spy?.mockRestore()
  const other = await opened(there, laptop)
  await act(async () => markSeenIn(jow(there), { ...seenIn(jow(here)) }))
  return { onPhone, told: seenIn(jow(here))[shownKey("owl")], other }
}

test.each([
  ["win", 1],
  ["owl", 2],
])("an older open question of %s above a gap makes nothing in the gap read on the other device", async (asker, unread) => {
  const now = { lead: "win", roster: roled }
  const asks = [question(10, asker)]
  const end = [said(100, "jow"), said(110, "owl")]
  const { onPhone, told, other } = await onPhoneAndLaptop(`gap-${asker}`, { ...now, messages: end, asks }, { ...now, messages: [...asks, said(50, "owl"), ...end] })
  expect([onPhone, told, owl()?.unread]).toEqual([0, shownMark({ from: 100, upTo: 110 }), unread])
  await other.show(owlChat)
  expect(owl()?.unread).toBe(0)
})

test("an open question that turns up only after the end was read is unread, and the end stays read", async () => {
  const room = "split-late-question"
  markSeenIn(jow(room), { main: 5 })
  const now = { lead: "win", roster: roled, messages: [said(100, "jow"), said(110, "owl")] }
  const ch = await opened(room, now)
  await ch.show(owlChat)
  expect(owl()?.unread).toBe(0)
  await ch.now({ ...now, asks: [question(10, "owl")] }, null)
  expect(owl()).toMatchObject({ unread: 1, asideSeen: 5 })
})

test("where the end that may be told lies before the first post on the screen, nothing is told", async () => {
  const messages = [said(19, "owl"), event(20, { op: "lead.standby", name: "win", on: true }), event(21, { op: "lead.duty", to: "win", from: 0 }), said(22, "owl")]
  const { told } = await onPhoneAndLaptop("cut-off", { lead: "win", messages }, { lead: "win", messages: [said(18, "owl"), ...messages, roleGone] })
  expect(told).toBeUndefined()
  expect(owl()?.unread).toBe(3)
})

test("a message that couldn't be opened ends the part, and is unread once it can be read", async () => {
  const now = { lead: "win", roster: roled }
  const { onPhone, told, other } = await onPhoneAndLaptop(
    "unopened",
    { ...now, messages: [said(7, "owl"), said(9, "owl")], holes: [8] },
    { ...now, messages: [said(7, "owl"), said(8, "owl"), said(9, "owl")] }
  )
  expect([onPhone, told, owl()?.unread]).toEqual([0, shownMark({ from: 9, upTo: 9 }), 2])
  await other.show(owlChat)
  expect(owl()?.unread).toBe(0)
})

test("the new line of a chat stands at the message that came in late, not at one that was read before it", async () => {
  const room = "split-late-between"
  markSeenIn(jow(room), { main: 5 })
  const now = { lead: "win", roster: roled }
  const ch = await opened(room, { ...now, messages: [said(7, "owl"), said(9, "owl")], holes: [8] })
  await ch.show(owlChat)
  await ch.now({ ...now, messages: [said(7, "owl"), said(8, "owl"), said(9, "owl")] }, null)
  expect(owl()).toMatchObject({ unread: 1, asideSeen: 7 })
})

describe("however the lead changes, a post nobody saw stays unread and never moves into the orchestrator's chat", () => {
  type Step = { from: string; ev?: Wire["ev"]; gone?: string; dm?: true }
  const post = (from: string): Step => ({ from })
  const by = (from: string, ev: Wire["ev"]): Step => ({ from, ev })
  const role = (member: string, to: string | null) => by("jow", { op: "role.set", member, role: to })
  const persona = (member: string, lead: boolean, wasLead: boolean) => by("jow", { op: "scope.set", member, pk: `pk-${member}`, scopes: null, lead, wasLead })
  const standby = by("jow", { op: "lead.standby", name: "win", on: true })
  const duty = (from: string, to: string, since: number) => by(from, { op: "lead.duty", to, from: since })
  const removed = (member: string) => by("jow", { op: "member.gone", member, pk: `pk-${member}` })
  const whisper = (from: string): Step => ({ from, dm: true })
  const both = [post("owl"), post("win")]
  const LOGS: Record<string, Step[]> = {
    "roles, back and forth": [...both, role("win", "lead"), ...both, role("owl", "lead"), ...both, role("win", "lead"), ...both, role("win", null), ...both],
    "a role, then a personality": [...both, role("win", "lead"), ...both, persona("win", true, true), ...both, persona("win", false, true), ...both],
    personalities: [...both, persona("owl", false, true), ...both, persona("win", true, false), ...both, persona("win", false, true), persona("owl", true, false), ...both],
    "duty handed on by the owner, then the role taken away": [...both, standby, duty("jow", "win", 0), ...both, role("owl", null), ...both],
    "duty handed on by the lead and back": [...both, standby, duty("owl", "win", 0), ...both, duty("win", "owl", 14), ...both, role("owl", null), ...both],
    "the one on duty is removed": [...both, standby, duty("jow", "win", 0), ...both, removed("win"), post("owl"), role("owl", null), post("owl")],
    "the one on duty is gone without a word": [...both, standby, duty("jow", "win", 0), ...both, { from: "owl", gone: "win" }, post("owl"), role("owl", null), post("owl")],
    "private messages in between": [...both, whisper("owl"), standby, duty("jow", "win", 0), whisper("owl"), whisper("win"), post("owl"), whisper("owl"), role("owl", null), whisper("owl"), ...both],
    "the lead is removed": [...both, removed("owl"), post("win"), role("win", "lead"), post("win")],
  }
  const chats: readonly (Where | null)[] = [null, general, { kind: "dm", with: "owl" }, winChat]

  test.each(Object.keys(LOGS))("%s", async (name) => {
    for (let walk = 0; walk < 40; walk++) {
      let dice = walk * 7919 + 13
      const next = () => (dice = (dice * 1103515245 + 12345) % 2147483648) >> 16
      const seen = new Set<number>()
      const aside = new Set<number>()
      const otherDevice = (where: Where, messages: Wire[]) => {
        const state = fold(messages, members, NOW)
        const asideOf = asideIn(state, messages)
        const upTo = lastIn(messages, state, "jow", where, asideOf)
        if (!upTo) return
        const apart = state.lead ? { messages, seen: seenIn(jow(room)), writer: writtenAside(state, messages) } : undefined
        const told = vouchedFor(marksOf(state, where, "jow", upTo, apart), seenIn(jow(room)), messages)
        markSeenIn(jow(room), told)
        const posts = messages.filter((m) => m.kind !== "event" && !m.dm)
        const there = where.kind === "dm" ? where.with : undefined
        const isToldWhole = there === undefined || told[asideKey(there)] !== undefined
        const shownThere = (m: { seq: number; aside?: string }) => posts.some((x) => asideOf(x) === there && (x.seq === m.seq || (isToldWhole && m.aside === there && x.seq > m.seq)))
        for (const m of openedChannel("kiwi")?.messages ?? []) {
          if (m.where.kind === "room" && (shownThere(m) || (isGeneral(where) && !m.aside && m.seq <= upTo))) seen.add(m.seq)
        }
      }
      const log: Wire[] = [said(10, "jow")]
      let members = everyone
      const room = `walk-${name}-${walk}`
      const now = (): Now => ({ messages: [...log], roster: members, lead: fold(log, members, NOW).lead })
      markSeenIn(jow(room), { main: 10 })
      let ch = await opened(room, now())
      for (const [i, step] of (LOGS[name] ?? []).entries()) {
        const seq = i + 11
        log.push(step.ev ? ({ ...said(seq, step.from), kind: "event", body: "", ev: step.ev } as Wire) : { ...said(seq, step.from), ...(step.dm ? { to: ["jow"], dm: true as const } : {}) })
        if (step.gone) members = members.map((r) => (r.name === step.gone ? { ...r, active: false } : r))
        if (walk % 3 === 2 && next() % 4 === 0) {
          await act(async () => root?.unmount())
          spy?.mockRestore()
          ch = await opened(room, now())
        } else await ch.now(now(), null)
        const there = chats[next() % chats.length] ?? null
        if (there && walk % 2) await act(async () => otherDevice(there, log.slice(next() % log.length)))
        const chat = chats[next() % chats.length] ?? null
        if (chat) await ch.show(chat)
        const channel = openedChannel("kiwi")
        if (!channel) throw new Error("the channel isn't open")
        const posts = channel.messages.filter((m) => !m.system && m.from !== "jow" && m.where.kind === "room")
        const at = (who: string | undefined) => posts.filter((m) => m.aside === who).map((m) => m.seq)
        const moved = posts.filter((m) => aside.has(m.seq) && !m.aside && m.from !== channel.lead).map((m) => m.seq)
        expect({ after: seq, moved: channel.lead ? moved : [] }).toEqual({ after: seq, moved: [] })
        for (const m of posts) if (m.aside) aside.add(m.seq)
        if (chat) for (const seq of at(chat.kind === "dm" ? chat.with : undefined)) seen.add(seq)
        await ch.show(null)
        const fresh = ch.one()?.fresh ?? []
        const where = `${name}, walk ${walk}, after #${seq}`
        expect({ where, lost: at(undefined).filter((seq) => !seen.has(seq) && !fresh.includes(seq)) }).toEqual({ where, lost: [] })
        for (const who of ["owl", "win"]) {
          const unseen = at(who).filter((seq) => !seen.has(seq))
          const direct = openedChannel("kiwi")?.directs.find((d) => d.with === who)
          expect({ where, who, hidden: unseen.filter((seq) => seq <= (direct?.asideSeen ?? 0)), short: unseen.length > (direct?.unread ?? 0) }).toEqual({ where, who, hidden: [], short: false })
        }
      }
      await act(async () => root?.unmount())
      root = null
      spy?.mockRestore()
    }
  })
})

test.each(["open", "menu"])("reading the orchestrator's chat (%s) where its earlier posts aren't loaded says nothing to other devices about them", async (way) => {
  const room = `split-lead-tail-${way}`
  markSeenIn(jow(room), { main: 10, "aside:win": 10 })
  const ch = await opened(room, { messages: [...takesOver(8000, "win"), said(9000, "jow"), said(9010), direct(9020)], lead: "win" })
  if (way === "open") {
    await ch.show(general)
    await ch.show(winChat)
  } else {
    await act(async () => makeActions().markRead("kiwi", general))
    await act(async () => makeActions().markRead("kiwi", winChat))
  }
  expect(seenIn(jow(room))).toMatchObject({ main: 9019, "aside:win": 10 })
})

test.each(["open", "menu"])("reading only an agent's direct message (%s) says nothing to other devices about its posts", async (way) => {
  const room = `split-direct-tail-${way}`
  markSeenIn(jow(room), { main: 10 })
  const ch = await opened(room, { messages: [...takesOver(8000, "win"), { ...direct(8010), from: "owl", pk: "pk-owl" }], lead: "win" })
  const owlChat: Where = { kind: "dm", with: "owl" }
  if (way === "open") await ch.show(owlChat)
  else await act(async () => makeActions().markRead("kiwi", owlChat))
  expect(seenIn(jow(room))).toEqual({ main: 10, [placeKey(dmPlace("jow", "owl"))]: 8010 })
})

test("marking the one chat as read from the menu clears an agent's skipped post too", async () => {
  const ch = await withUnread("split-menu")
  await ch.now({ messages: ch.log, lead: null }, null)
  expect(ch.one()).toEqual({ unread: 1, fresh: [20] })
  await act(async () => makeActions().markRead("kiwi", general))
  expect(ch.one()).toEqual({ unread: 0, fresh: [] })
})

test("what one account reads or marks read leaves the marks of another account on the same channel alone (#3808)", async () => {
  const room = "split-two-accounts"
  const sam = readerOf(room, "pk-sam")
  markSeenIn(sam, { main: 5 })
  markSeenIn(jow(room), { main: 10 })
  const ch = await opened(room, { messages: [said(10), said(20)], lead: null })
  expect(ch.one()?.unread).toBe(1)
  await ch.show(general)
  expect([ch.one()?.unread, seenIn(sam)]).toEqual([0, { main: 5 }])
  await act(async () => makeActions().markChannelRead("kiwi", 30))
  expect([seenIn(jow(room))[READ_FLOOR], seenIn(sam)]).toEqual([30, { main: 5 }])
})
