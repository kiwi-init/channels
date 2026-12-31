import "~/i18n/en/v2"

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, spyOn, test } from "bun:test"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"

import * as members from "@kiwi/channel/store.ts"
import * as channels from "@kiwi/channel/use-channel.ts"
import type { SendOptions } from "@kiwi/core/client.ts"
import type { Message as Wire } from "@kiwi/core/protocol.ts"
import { fold, type Roster } from "@kiwi/core/state.ts"
import type { LeadTurn, TurnAnswer, TurnReach, TurnSend } from "@kiwi/core/lead-turns.ts"
import { attached, composerKey, drafts } from "~/chat/drafts"
import { t } from "~/i18n/i18n"
import { OpenMember } from "~/live/channel"
import { openedChannel, openedRun } from "~/live/store"
import { restoreUnsent, unsentIn } from "~/live/unsent"
import { ownerOf } from "~/live/unsent-shelf"
import "~/live/where-is"
import type { SendExtras, Where } from "~/model"
import { wordsRaw } from "~/words"

const NOW = 1_800_000_000_000
const general: Where = { kind: "room", room: "general" }
const roster: Roster = [
  { name: "jow", pk: "pk-jow", owner: true, at: 0, active: true, kind: "human" },
  { name: "atlas", pk: "pk-atlas", owner: false, at: 0, active: true, kind: "agent" },
]
const member = { code: "kiwi", identity: { name: "jow", pk: "pk-jow" }, access: { roomId: "room" }, at: 0 } as unknown as members.StoredMember
const state = { ...fold([], roster, NOW), lead: "atlas" }

const onRelay: Wire[] = []

type Answer = (body: string, opts: SendOptions) => Promise<number>

function handleOf(connection: "live" | "reconnecting", send: Answer): channels.ChannelHandle {
  const none = async () => {}
  return {
    ch: {
      syncMarks: () => new Promise(() => {}),
      olderRows: async (before: number, limit: number) => ({ rows: onRelay.filter((m) => m.seq < before).slice(-limit), done: true }),
      openRows: async (rows: readonly Wire[]) => rows,
    },
    connection,
    gone: null,
    messages: [],
    reach: [],
    roster,
    rosterIn: true,
    state,
    online: new Map(),
    asleep: [],
    answered: true,
    isOwner: false,
    requests: [],
    send,
    refreshRequests: none,
    refreshRoster: none,
    head: 0,
    marks: new Map(),
    pkOf: (name: string) => `pk-${name}`,
    foldFrom: () => state,
    snapshotTooBig: false,
    github: null,
    ready: true,
    caughtUp: true,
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

const GLOBALS = ["window", "document", "localStorage", "location", "kiwi", "IS_REACT_ACT_ENVIRONMENT"] as const
const saved = GLOBALS.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
const spies: { mockRestore: () => void }[] = []
const kept = new Map<string, string>()
const storage = { length: 0, key: () => null, getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) }
let root: Root | null = null
const shown = new Set<() => void>()

const set = (name: (typeof GLOBALS)[number], value: unknown) => Object.defineProperty(globalThis, name, { configurable: true, writable: true, value })

beforeAll(() => {
  set("localStorage", storage)
  set("window", globalThis)
  set("document", {
    hidden: false,
    documentElement: { dataset: {} },
    addEventListener: (on: string, f: () => void) => on === "visibilitychange" && shown.add(f),
    removeEventListener: (_: string, f: () => void) => shown.delete(f),
  })
  set("location", { search: "?v2=1" })
  set("IS_REACT_ACT_ENVIRONMENT", true)
})

afterAll(() => {
  for (const [name, was] of saved) {
    if (was) Object.defineProperty(globalThis, name, was)
    else Reflect.deleteProperty(globalThis, name)
  }
})

beforeEach(() => {
  drafts.clear()
  kept.clear()
  onRelay.length = 0
  restoreUnsent(null)
  jest.useFakeTimers({ now: NOW })
})

afterEach(async () => {
  await act(async () => root?.unmount())
  root = null
  restoreUnsent(null)
  for (const spy of spies.splice(0)) spy.mockRestore()
  jest.useRealTimers()
})

const offline: Answer = () => Promise.reject(new Error("offline"))
const REACH: TurnReach = { takes: true, images: true, midTurn: "after" }

function daemon(reach: TurnReach = REACH) {
  const turns = new Map<string, LeadTurn>()
  const sends: TurnSend[] = []
  const state = { reach, silent: false, lost: false, refuse: null as TurnAnswer | null, hold: null as Promise<void> | null }
  const take = (s: TurnSend): LeadTurn => {
    const { id, body, to, re, reIds } = s
    const had = turns.get(id)
    if (had) return had
    const payload = { id, from: "jow", body, ...(to ? { to } : {}), ...(re ? { re } : {}), ...(reIds ? { reIds } : {}) }
    const turn: LeadTurn = { id, at: Date.now(), payload, session: "waiting", copy: { state: "waiting" }, reply: null }
    turns.set(id, turn)
    return turn
  }
  const kiwi = {
    getSnapshot: () => ({ relayUrl: "", person: null, channels: [], computers: [], phones: [], pending: [], personalities: [] }),
    onStore: () => () => {},
    leadReach: async () => state.reach,
    leadSend: async (s: TurnSend) => {
      sends.push(s)
      await state.hold
      if (state.refuse) return state.refuse
      if (state.silent) throw new Error("no answer")
      const turn = take(s)
      if (state.lost) throw new Error("the answer was lost")
      return { turn }
    },
    leadTurns: async () => (state.silent ? Promise.reject(new Error("no answer")) : { turns: [...turns.values()], seen: null }),
    leadWithdraw: async (_ask: unknown, payload: { id: string }): Promise<TurnAnswer> => {
      const turn = turns.get(payload.id)!
      if (turn.session !== "waiting") return { refused: "too_late", why: "given" }
      const next: LeadTurn = { ...turn, session: "withdrawn", copy: { state: "none" } }
      turns.set(payload.id, next)
      return { turn: next }
    },
  }
  set("kiwi", new Proxy(kiwi, { get: (on, name) => Reflect.get(on, name) ?? (/^on[A-Z]/.test(String(name)) ? () => () => {} : () => new Promise(() => {})) }))
  return {
    sends,
    state,
    turns,
    answer: (id: string, words: string) => turns.set(id, { ...turns.get(id)!, session: "answered", reply: { id: `${id}-r`, body: words, at: Date.now(), answers: [id], copy: { state: "waiting" } } }),
  }
}

async function opened(send: Answer = offline) {
  const relayed: string[] = []
  const wired: SendOptions[] = []
  let handle = handleOf("reconnecting", (body, opts) => {
    relayed.push(body)
    wired.push(opts)
    return send(body, opts)
  })
  spies.push(spyOn(channels, "useChannel").mockImplementation(() => handle))
  root = createRoot(container() as unknown as HTMLElement)
  const draw = () => act(async () => root?.render(<OpenMember member={member} view={{ where: null, task: null, thread: null }} />))
  await draw()
  const rows = () => (openedChannel("kiwi")?.messages ?? []).map((m) => `${m.from}: ${wordsRaw(m.text)}${m.failed === undefined ? "" : " (failed)"}`)
  return {
    relayed,
    wired,
    rows,
    lands: async (...messages: Wire[]) => {
      handle = { ...handle, messages, head: messages.at(-1)?.seq ?? 0 }
      await draw()
    },
    messages: () => openedChannel("kiwi")?.messages ?? [],
    say: async (text: string, extras: SendExtras = {}) => {
      await act(async () => {
        void openedRun("kiwi")
          ?.post(general, text, extras)
          .catch(() => {})
      })
      for (let i = 0; i < 4; i++) await act(async () => void jest.advanceTimersByTime(1_000))
    },
    pass: async (ms: number) => {
      for (let t = 0; t < ms; t += 1_000) await act(async () => void jest.advanceTimersByTime(1_000))
    },
  }
}

test("with the relay down, what you type goes straight in and its answer shows, each once", async () => {
  const d = daemon()
  const ch = await opened()
  await ch.say("ship it")
  d.answer(d.sends[0]!.id, "Shipped.")
  await ch.pass(3_000)
  expect(ch.relayed).toEqual([])
  expect(d.sends).toHaveLength(1)
  expect(ch.rows()).toEqual(["jow: ship it", "atlas: Shipped."])
  expect(openedChannel("kiwi")?.direct).toEqual({ images: true })
  expect(openedChannel("kiwi")?.people.find((p) => p.name === "atlas")?.presence).toBe("online")
})

test("an orchestrator on another computer is written to on that computer", async () => {
  const d = daemon()
  const lead = roster.find((m) => m.name === "atlas")!
  Object.assign(lead, { from: { pk: "studio-pk", label: "Studio" } })
  try {
    const ch = await opened()
    await ch.say("ship it")
    expect(d.sends.map((s) => s.on)).toEqual(["studio-pk"])
    expect(ch.relayed).toEqual([])
  } finally {
    Reflect.deleteProperty(lead, "from")
  }
})

test("after the app is closed and reopened with the relay still down, both are there again, once", async () => {
  const d = daemon()
  const first = await opened()
  await first.say("ship it")
  d.answer(d.sends[0]!.id, "Shipped.")
  await act(async () => root?.unmount())
  restoreUnsent(null)
  const again = await opened()
  await again.pass(2_000)
  expect(again.rows()).toEqual(["jow: ship it", "atlas: Shipped."])
  expect(d.sends).toHaveLength(1)
})

test("a lost answer sends the same ID again, and never through the channel", async () => {
  const d = daemon()
  d.state.lost = true
  const ch = await opened()
  await ch.say("ship it")
  expect(new Set(d.sends.map((s) => s.id)).size).toBe(1)
  expect(d.turns.size).toBe(1)
  expect(ch.relayed).toEqual([])
  expect(ch.rows()).toEqual(["jow: ship it"])
})

test("a daemon that stays silent leaves the message marked, and it goes by itself once the daemon answers", async () => {
  const d = daemon()
  const ch = await opened()
  d.state.silent = true
  await ch.say("ship it")
  expect(ch.rows()).toEqual(["jow: ship it (failed)"])
  d.state.silent = false
  await ch.pass(20_000)
  expect(d.turns.size).toBe(1)
  expect(ch.relayed).toEqual([])
  expect(ch.rows()).toEqual(["jow: ship it"])
})

test("a refusal sends it the usual way, and the chat says why", async () => {
  const d = daemon()
  d.state.refuse = { refused: "not_proved", why: "another app" }
  const ch = await opened(async () => 1)
  await ch.say("ship it")
  expect(d.sends).toHaveLength(1)
  expect(ch.relayed).toEqual(["ship it"])
  expect(openedChannel("kiwi")?.detour).toEqual({ code: "not_proved", why: "another app" })
})

test("when the orchestrator runs somewhere else, it's sent as before, with nothing said about it", async () => {
  const d = daemon({ takes: false, code: "not_hosted", why: "not here" })
  const ch = await opened(async () => 1)
  await ch.say("ship it")
  expect(d.sends).toEqual([])
  expect(ch.relayed).toEqual(["ship it"])
  expect(openedChannel("kiwi")?.detour).toBeUndefined()
})

test("a reply to a message the channel doesn't have yet names it by its ID", async () => {
  const d = daemon()
  const ch = await opened()
  await ch.say("ship it")
  d.answer(d.sends[0]!.id, "Shipped.")
  await ch.pass(3_000)
  await ch.say("thanks", { replyTo: ch.messages()[1]!.seq })
  expect(d.sends[1]).toMatchObject({ body: "thanks", reIds: [`${d.sends[0]!.id}-r`] })
  expect(d.sends[1]!.re).toBeUndefined()
})

describe("a reply to a message that isn't in the channel yet, while the orchestrator can't take it (#3669)", () => {
  const wire = (id: string, seq: number, from: string, body: string) => ({ v: 1, id, seq, from, pk: `pk-${from}`, sigOk: true, kind: "msg", body, ts: NOW, rts: NOW }) as Wire

  async function answered() {
    const d = daemon()
    const ch = await opened(async () => 9)
    await ch.say("ship it")
    const id = d.sends[0]!.id
    d.answer(id, "Shipped.")
    await ch.pass(3_000)
    d.state.refuse = { refused: "not_here", why: "away" }
    return { d, ch, id, reply: ch.messages()[1]!.seq }
  }

  test("goes out once its target has a number, as a reply and to the one it answers", async () => {
    const { ch, id, reply } = await answered()
    await ch.say("thanks", { replyTo: reply })
    await ch.pass(20_000)
    expect(ch.relayed).toEqual([])
    expect(ch.rows()).toContain("jow: thanks")
    await ch.lands(wire(id, 4, "jow", "ship it"), wire(`${id}-r`, 5, "atlas", "Shipped."))
    expect(ch.wired).toMatchObject([{ re: [5], to: ["atlas"] }])
  })

  test("doesn't hold up what is written after it", async () => {
    const { ch, reply } = await answered()
    await ch.say("thanks", { replyTo: reply })
    await ch.say("and the notes?")
    expect(ch.relayed).toEqual(["and the notes?"])
  })

  test("goes out at once and without it when the target was taken back", async () => {
    const { d, ch, id, reply } = await answered()
    const turn = d.turns.get(id)!
    d.turns.set(id, { ...turn, reply: { ...turn.reply!, copy: { state: "none" } } })
    await ch.pass(3_000)
    await ch.say("thanks", { replyTo: reply })
    expect(ch.relayed).toEqual(["thanks"])
    expect(ch.wired[0]!.re).toBeUndefined()
  })

  test("still finds a target that was refused and copied again within the minute", async () => {
    const { d, ch, id, reply } = await answered()
    const turn = d.turns.get(id)!
    d.turns.set(id, { ...turn, reply: { ...turn.reply!, copy: { state: "refused" } } })
    await ch.pass(3_000)
    await ch.say("thanks", { replyTo: reply })
    await ch.pass(20_000)
    expect(ch.relayed).toEqual([])
    await ch.lands(wire(`${id}-r`, 5, "atlas", "Shipped."))
    expect(ch.wired).toMatchObject([{ re: [5], to: ["atlas"] }])
  })

  test("never answers somebody else's message that came first under the same id", async () => {
    const { ch, id, reply } = await answered()
    await ch.say("thanks", { replyTo: reply })
    await ch.lands(wire(`${id}-r`, 5, "win", "mine now"))
    expect(ch.relayed).toEqual([])
    await ch.lands(wire(`${id}-r`, 5, "win", "mine now"), wire(`${id}-r`, 6, "atlas", "Shipped."))
    expect(ch.wired).toMatchObject([{ re: [6], to: ["atlas"] }])
  })

  test("is still addressed when only the number of its target is known", async () => {
    const { d, ch, id, reply } = await answered()
    const turn = d.turns.get(id)!
    await ch.say("thanks", { replyTo: reply })
    onRelay.push(wire(`${id}-r`, 5, "atlas", "Shipped."))
    d.turns.set(id, { ...turn, reply: { ...turn.reply!, copy: { state: "published", seq: 5 } } })
    await ch.pass(3_000)
    expect(ch.wired).toMatchObject([{ re: [5], to: ["atlas"] }])
  })

  test("doesn't go out when its target landed in another conversation, and stays a line that still answers it", async () => {
    const { ch, id, reply } = await answered()
    await ch.say("thanks", { replyTo: reply })
    await ch.lands({ ...wire(`${id}-r`, 5, "atlas", "Shipped."), room: "design" })
    await ch.pass(1_000)
    expect(ch.wired).toEqual([])
    expect(unsentIn(ownerOf("room", "pk-jow"))).toMatchObject([{ text: "thanks", replyId: `${id}-r`, replyFrom: "atlas", failed: t("live.rare.place.unknown"), byHand: true }])
    expect(drafts.get(composerKey("kiwi", general)) ?? "").toBe("")
  })

  test("with a file in a shared doc, is told where its target landed before the file goes up", async () => {
    const { ch, id, reply } = await answered()
    const asked = () => openedRun("kiwi")!.landsAt!(general, reply, undefined).catch((e: Error) => e.message)
    const [here, there] = [asked(), asked()]
    await ch.lands(wire(`${id}-r`, 5, "atlas", "Shipped."))
    await ch.pass(1_000)
    expect(await Promise.all([here, there])).toEqual([5, 5])
  })

  test("with a file in a shared doc, stops when its target landed in another conversation, and goes without a target that never lands", async () => {
    const { ch, id, reply } = await answered()
    const never = openedRun("kiwi")!.landsAt!(general, reply, undefined)
    await ch.pass(70_000)
    expect(await never).toBeUndefined()
    const elsewhere = openedRun("kiwi")!.landsAt!(general, reply, undefined).catch((e: Error) => e.message)
    await ch.lands({ ...wire(`${id}-r`, 5, "atlas", "Shipped."), room: "design" })
    await ch.pass(1_000)
    expect(await elsewhere).toBe("Channels can't tell where that message is, so nothing was sent")
  })

  test("says what it waits for after five seconds", async () => {
    const { ch, id, reply } = await answered()
    const waits = () => ch.messages().find((m) => wordsRaw(m.text) === "thanks")?.awaits
    await ch.say("thanks", { replyTo: reply })
    expect(waits()).toBeUndefined()
    await ch.pass(2_000)
    expect(waits()).toBe(true)
    await ch.lands(wire(id, 4, "jow", "ship it"), wire(`${id}-r`, 5, "atlas", "Shipped."))
    expect(waits()).toBeUndefined()
  })

  test("an image goes along when the target is there", async () => {
    const { ch, id, reply } = await answered()
    const image = { name: "a.png", mime: "image/png", data: "aGk=" }
    await ch.say("this one", { replyTo: reply, images: [image] })
    await ch.lands(wire(`${id}-r`, 5, "atlas", "Shipped."))
    expect(ch.wired).toMatchObject([{ re: [5], imgs: [image] }])
  })

  test("doesn't start to wait when the refusal comes after the channel was closed", async () => {
    const { d, ch, reply } = await answered()
    let refuse = () => {}
    d.state.hold = new Promise<void>((r) => (refuse = r))
    await ch.say("thanks", { replyTo: reply })
    await act(async () => root?.unmount())
    root = null
    await act(async () => refuse())
    for (let i = 0; i < 70; i++) await act(async () => void jest.advanceTimersByTime(1_000))
    expect(ch.relayed).toEqual([])
    expect(unsentIn(ownerOf("room", "pk-jow"))).toMatchObject([{ text: "thanks", failed: "Couldn't send", replyFrom: "atlas" }])
  })

  test("stays when the channel closes while it is in line behind another message", async () => {
    const d = daemon()
    let through = (seq: number) => void seq
    const ch = await opened(() => new Promise<number>((r) => (through = r)))
    await ch.say("ship it")
    const id = d.sends[0]!.id
    d.answer(id, "Shipped.")
    await ch.pass(3_000)
    d.state.refuse = { refused: "not_here", why: "away" }
    const reply = ch.messages()[1]!.seq
    await ch.say("first")
    await ch.say("thanks", { replyTo: reply })
    await ch.lands(wire(`${id}-r`, 5, "atlas", "Shipped."))
    expect(ch.relayed).toEqual(["first"])
    await act(async () => root?.unmount())
    root = null
    await act(async () => through(9))
    for (let i = 0; i < 5; i++) await act(async () => void jest.advanceTimersByTime(1_000))
    expect(ch.relayed).toEqual(["first"])
    expect(unsentIn(ownerOf("room", "pk-jow")).filter((p) => p.failed)).toMatchObject([{ text: "thanks" }])
  })

  test("waits a minute for a target that is on its way, then the words go without it", async () => {
    const { ch, reply } = await answered()
    await ch.say("thanks", { replyTo: reply })
    await ch.pass(50_000)
    expect(ch.relayed).toEqual([])
    await ch.pass(12_000)
    expect(ch.relayed).toEqual(["thanks"])
  })

  test("finds its target by its author even when the turn left the list while it was written", async () => {
    const { d, ch, id, reply } = await answered()
    d.turns.clear()
    await ch.pass(3_000)
    await ch.say("thanks", { replyTo: reply })
    expect(ch.relayed).toEqual([])
    await ch.lands(wire(`${id}-r`, 5, "win", "mine now"))
    expect(ch.relayed).toEqual([])
    await ch.lands(wire(`${id}-r`, 5, "win", "mine now"), wire(`${id}-r`, 6, "atlas", "Shipped."))
    expect(ch.wired).toMatchObject([{ re: [6], to: ["atlas"] }])
  })

  test("waits only ten seconds for one nobody knows", async () => {
    const { d, ch, reply } = await answered()
    d.turns.clear()
    await ch.pass(3_000)
    await ch.say("thanks", { replyTo: reply })
    expect(ch.relayed).toEqual([])
    await ch.pass(8_000)
    expect(ch.relayed).toEqual(["thanks"])
  })

  test("never goes out when the channel closes while it waits, and is still there as unsent", async () => {
    const { ch, reply } = await answered()
    await ch.say("thanks", { replyTo: reply })
    await act(async () => root?.unmount())
    root = null
    for (let i = 0; i < 70; i++) await act(async () => void jest.advanceTimersByTime(1_000))
    expect(ch.relayed).toEqual([])
    expect(unsentIn(ownerOf("room", "pk-jow"))).toMatchObject([{ text: "thanks", failed: "Couldn't send" }])
  })

  test("an image as an answer to a local reply never carries a local thread number", async () => {
    const { ch, reply } = await answered()
    await ch.say("this one", { replyTo: reply, inThread: ch.messages()[0]!.seq, images: [{ name: "a.png", mime: "image/png", data: "aGk=" }] })
    await ch.pass(61_000)
    expect(ch.relayed).toEqual(["this one"])
    expect(ch.wired[0]!.re).toBeUndefined()
  })
})

test("a message taken back before it's read returns to the box, with its image", async () => {
  daemon()
  const ch = await opened()
  const image = { name: "a.png", mime: "image/png", data: "aGk=" }
  await ch.say("ship it", { images: [image] })
  expect(ch.messages()[0]!.images).toHaveLength(1)
  await act(async () => openedRun("kiwi")!.takeBack(ch.messages()[0]!.local!.id))
  await ch.pass(2_000)
  const box = composerKey("kiwi", general)
  expect(ch.rows()).toEqual([])
  expect([drafts.get(box), attached.get(box)]).toEqual(["ship it", [image]])
})

test("a hidden window doesn't ask the daemon again until it's shown", async () => {
  const d = daemon()
  const ch = await opened()
  await ch.say("ship it")
  const page = document as unknown as { hidden: boolean }
  page.hidden = true
  await ch.pass(2_000)
  d.answer(d.sends[0]!.id, "Shipped.")
  await ch.pass(5_000)
  expect(ch.rows()).toEqual(["jow: ship it"])
  page.hidden = false
  for (const back of shown) back()
  await ch.pass(2_000)
  expect(ch.rows()).toEqual(["jow: ship it", "atlas: Shipped."])
})
