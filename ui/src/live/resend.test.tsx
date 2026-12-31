import "~/i18n/en/v2"

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, spyOn, test } from "bun:test"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"

import * as members from "@kiwi/channel/store.ts"
import * as channels from "@kiwi/channel/use-channel.ts"
import type { SendOptions } from "@kiwi/core/client.ts"
import type { LeadTurn } from "@kiwi/core/lead-turns.ts"
import type { Message as Wire } from "@kiwi/core/protocol.ts"
import { Rejected } from "@kiwi/core/refusals.ts"
import { fold, type Roster } from "@kiwi/core/state.ts"
import { onTakeOut } from "~/chat/doc/give-back"
import { attached, chooseReply, composerKey, drafts, edited, giveBackAs, replyBack, replyIn, takeReturned } from "~/chat/drafts"
import { authorShown, numberNow, replyTo, resolved, savedReply } from "~/chat/reply"
import { returnedOnDisk } from "~/chat/returned"
import { forgetStashes, linesNow, stashText } from "~/chat/stash"
import * as secretsModule from "@kiwi/secrets/secrets.ts"
import { t } from "~/i18n/i18n"
import * as toasts from "~/kit/toasts"
import { makeActions } from "~/live/actions"
import { OpenMember } from "~/live/channel"
import { HomeMembers } from "~/live/home"
import * as leadTurns from "~/live/lead-turns"
import { openedChannel, openedRun } from "~/live/store"
import { changeUnsent, forgetUnsent, restoreUnsent, rowOf, returnUnsent, unsentIn } from "~/live/unsent"
import { ownerOf, type RecordShelf } from "~/live/unsent-shelf"
import type { Message, SendExtras, Upload, Where } from "~/model"
import { wrote } from "~/words"

const NOW = 1_800_000_000_000
const general: Where = { kind: "room", room: "general" }
const roster: Roster = [{ name: "jow", pk: "pk-jow", owner: true, at: 0, active: true, kind: "human" }]
const member = { code: "kiwi", identity: { name: "jow", pk: "pk-jow" }, access: { roomId: "room" }, at: 0 } as unknown as members.StoredMember
const answered = { v: 1, id: "m7", seq: 7, from: "jow", pk: "pk-jow", sigOk: true, ts: NOW, kind: "msg", body: "the plan" } as Wire
const ops = { v: 1, id: "ops", seq: 1, from: "jow", pk: "pk-jow", sigOk: true, ts: NOW, kind: "event", body: "", ev: { op: "room.create", id: "ops", name: "ops" } } as Wire
const state = fold([ops, answered], roster, NOW)
const me = ownerOf("room", "pk-jow")
const replyAt = (seq: number, from: string, local?: Message["local"]) => replyTo({ seq, from, at: NOW, text: wrote(""), where: general, ...(local ? { local } : {}) })
const ROWS = "kiwi:unsent:notes"
const notes = () => [...kept].filter(([k]) => k.startsWith("kiwi:unsent:note:")).map(([, v]) => v)

const stored: { image: () => string | null } = { image: () => "cG5n" }

type Answer = (body: string, opts: SendOptions) => Promise<number>

function handleOf(connection: "live" | "reconnecting", send: Answer): channels.ChannelHandle {
  const none = async () => {}
  return {
    ch: {
      syncMarks: () => new Promise(() => {}),
      image: async () => stored.image(),
      fileData: async () => "cGRm",
      putFileData: async (name: string, mime: string) => ({ name, mime, size: 3, pieces: [] }),
    },
    connection,
    gone: null,
    messages: [answered],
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

const GLOBALS = ["window", "document", "localStorage", "IS_REACT_ACT_ENVIRONMENT"] as const
const saved = GLOBALS.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
const spies: { mockRestore: () => void }[] = []
const kept = new Map<string, string>()
const storage = {
  get length() {
    return kept.size
  },
  key: (i: number) => [...kept.keys()][i] ?? null,
  getItem: (k: string) => kept.get(k) ?? null,
  setItem: (k: string, v: string) => void kept.set(k, v),
  removeItem: (k: string) => void kept.delete(k),
}
let root: Root | null = null

const set = (name: (typeof GLOBALS)[number], value: unknown) => Object.defineProperty(globalThis, name, { configurable: true, writable: true, value })

beforeAll(() => {
  set("localStorage", storage)
  set("window", globalThis)
  set("document", { hidden: false, addEventListener() {}, removeEventListener() {} })
  set("IS_REACT_ACT_ENVIRONMENT", true)
})

afterAll(() => {
  for (const [name, was] of saved) {
    if (was) Object.defineProperty(globalThis, name, was)
    else Reflect.deleteProperty(globalThis, name)
  }
})

beforeEach(() => {
  kept.clear()
  turnsNow = []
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

const askedLead: string[] = []
let turnsNow: LeadTurn[] = []
const taken = (id: string): LeadTurn => ({ id, at: NOW, payload: { id, from: "jow", body: "ship it" }, session: "waiting", copy: { state: "waiting" }, reply: null })

const lineOf = (up: boolean) =>
  ({ reach: up ? { takes: true, images: true } : null, reachNow: async () => null, turns: turnsNow, send: async ({ id }: { id: string }) => (askedLead.push(id), "unsure") }) as unknown as ReturnType<
    typeof leadTurns.useLeadLine
  >

async function opened() {
  const relay = new Map<string, string>()
  const tried: { body: string; id: string | undefined; block: string | undefined; imgs: number }[] = []
  const land: Answer = async (body, opts) => {
    const id = opts.cid ?? `new-${relay.size}`
    if (!relay.has(id)) relay.set(id, body)
    return [...relay.keys()].indexOf(id) + 1
  }
  let answer = offline
  const send: Answer = (body, opts) => {
    tried.push({ body, id: opts.cid, block: opts.block?.id, imgs: opts.imgs?.length ?? 0 })
    return answer(body, opts)
  }
  let handle = handleOf("reconnecting", send)
  let line = lineOf(false)
  spies.push(spyOn(leadTurns, "useLeadLine").mockImplementation(() => line))
  spies.push(spyOn(channels, "useChannel").mockImplementation(() => handle))
  root = createRoot(container() as unknown as HTMLElement)
  const draw = () => act(async () => root?.render(<OpenMember member={member} view={{ where: null, task: null, thread: null }} />))
  await draw()
  return {
    relay,
    tried,
    say: (text: string, extras: SendExtras = {}, where = general) =>
      act(
        async () =>
          void openedRun("kiwi")
            ?.post(where, text, extras)
            .catch(() => {})
      ),
    discard: (key: number) => act(async () => void openedRun("kiwi")?.discard(key)),
    toDraft: async () => {
      let why: unknown = null
      await act(
        async () =>
          void openedRun("kiwi")
            ?.discard(unsentIn(me)[0]?.key ?? 0)
            .catch((err: unknown) => (why = err))
      )
      return why instanceof Error ? why.message : null
    },
    retry: () =>
      act(
        async () =>
          void openedRun("kiwi")
            ?.retry(unsentIn(me)[0]?.key ?? 0)
            .catch(() => {})
      ),
    live: async (next: Answer = land) => {
      answer = next
      handle = handleOf("live", send)
      await draw()
    },
    home: async () => {
      spies.push(spyOn(members, "loadMember").mockImplementation(() => member))
      spies.push(spyOn(secretsModule, "useSecrets").mockImplementation(() => ({ channels: [{ code: "kiwi", access: { roomId: "room" } }] }) as unknown as ReturnType<typeof secretsModule.useSecrets>))
      await act(async () => root?.render(<HomeMembers />))
      expect(openedRun("kiwi")?.hold).toBeUndefined()
    },
    away: async () => {
      handle = handleOf("reconnecting", send)
      await draw()
    },
    arrived: async (m: Wire) => {
      handle = { ...handleOf("live", send), messages: [m], head: m.seq }
      await draw()
    },
    holding: async (part: Partial<channels.ChannelHandle>) => {
      handle = { ...handle, ...part }
      await draw()
    },
    lead: async (up: boolean) => {
      line = lineOf(up)
      await draw()
    },
    answers: (next: Answer) => void (answer = next),
    land,
    pass: (ms: number) => act(async () => void jest.advanceTimersByTime(ms)),
  }
}

const quit = async () => {
  const onDisk = new Map(kept)
  await act(async () => root?.unmount())
  root = null
  return () => {
    for (const [k, v] of onDisk) kept.set(k, v)
  }
}

test("after a restart, a reply that waits for its target holds up nobody, and goes with its picture once the target is there (#3669)", async () => {
  const rows = new Map<string, unknown>()
  const shelf: RecordShelf = {
    all: async () => [...rows],
    put: async (owner, row) => void rows.set(`${owner}\n${row.id}`, structuredClone(row)),
    drop: async (owner, id) => void rows.delete(`${owner}\n${id}`),
    tidy: async () => {},
    clear: async () => rows.clear(),
  }
  await restoreUnsent(shelf, storage)
  const ch = await opened()
  await ch.live(offline)
  changeUnsent(me, () => [
    { ...rowOf(general, "and the notes", "the-other", 1, {}), at: NOW - 3_000 },
    { ...rowOf(general, "see this", "the-reply", 2, { replyId: "the-target", replyFrom: "atlas", images: [{ name: "a.png", mime: "image/png", data: "aGk=" }] }), at: NOW - 2_000 },
    { ...rowOf(general, "and the pictures", "the-last", 3, {}), at: NOW - 1_000 },
  ])
  await act(async () => root?.unmount())
  await restoreUnsent(shelf, storage)

  const after = await opened()
  const wired: SendOptions[] = []
  await after.live(async (body, opts) => (wired.push(opts), after.land(body, opts)))
  await after.pass(3_000)
  expect(after.tried.map((x) => x.body)).toEqual(["and the notes", "and the pictures"])
  await after.arrived({ v: 1, id: "the-target", seq: 5, from: "atlas", pk: "pk-atlas", sigOk: true, kind: "msg", body: "Shipped.", ts: NOW, rts: NOW } as Wire)
  expect(after.tried.map((x) => x.body)).toEqual(["and the notes", "and the pictures", "see this"])
  expect(wired.at(-1)).toMatchObject({ re: [5], to: ["atlas"], cid: "the-reply", imgs: [{ name: "a.png" }] })
})

test.each([{ state: "published", seq: 8 }, { state: "waiting" }] as const)("a reply saved without the author of its target goes out at once and without a target, %j (#3669)", async (copy) => {
  turnsNow = [{ ...taken("same-id"), copy }]
  kept.set(ROWS, JSON.stringify({ [`${me}\nold`]: { key: 1, where: general, text: "thanks", at: NOW - 2_000, id: "old", replyId: "same-id" } }))
  await restoreUnsent(null, storage)
  expect(unsentIn(me)).toMatchObject([{ text: "thanks", replyId: "same-id" }])
  const ch = await opened()
  const posted: SendOptions[] = []
  await ch.live(async (body, opts) => (posted.push(opts), ch.land(body, opts)))
  await ch.pass(3_000)
  expect(posted).toMatchObject([{ cid: "old" }])
  expect(posted[0]).not.toHaveProperty("re")
  expect(posted[0]).not.toHaveProperty("to")
})

describe("a message cut short by a quit, reopened late (#3659)", () => {
  const cut = async (ago: number) => {
    kept.set(ROWS, JSON.stringify({ [`${me}\na`]: { key: 1, where: general, text: "ship it", at: NOW - ago, id: "a" } }))
    await restoreUnsent(null, storage)
  }

  test("past its 50 minutes it is not confirmed and waits for Retry, also after another restart", async () => {
    await cut(51 * 60_000)
    const ch = await opened()
    await ch.live()
    await ch.pass(60_000)
    expect(ch.tried).toEqual([])
    expect(unsentIn(me)).toMatchObject([{ text: "ship it", id: "a", failed: expect.any(String), unsure: true }])
    ;(await quit())()
    await restoreUnsent(null, storage)
    expect(unsentIn(me)).toMatchObject([{ text: "ship it", id: "a", failed: expect.any(String), unsure: true }])

    const after = await opened()
    await after.live()
    await after.retry()
    expect(after.tried).toMatchObject([{ body: "ship it", id: "a" }])
    expect([...after.relay.values()]).toEqual(["ship it"])
  })

  test("goes away for good once the history shows that it arrived", async () => {
    await cut(61 * 60_000)
    const ch = await opened()
    await ch.pass(1_000)
    expect(unsentIn(me)).toHaveLength(1)
    await ch.arrived({ v: 1, id: "a", seq: 5, from: "jow", pk: "pk-jow", sigOk: true, kind: "msg", body: "ship it", ts: NOW - 61 * 60_000, rts: NOW - 61 * 60_000 } as Wire)
    expect(unsentIn(me)).toEqual([])
    expect([kept.has(ROWS), notes()]).toEqual([false, []])
    expect(ch.tried).toEqual([])
  })

  test("one whose 50 minutes run out while there is no connection says so then", async () => {
    await cut(40 * 60_000)
    const ch = await opened()
    await ch.pass(9 * 60_000)
    expect(unsentIn(me).map((p) => p.failed)).toEqual([undefined])
    await ch.pass(2 * 60_000)
    expect(unsentIn(me).map((p) => typeof p.failed)).toEqual(["string"])
  })

  test("one still inside its 50 minutes goes by itself", async () => {
    await cut(40 * 60_000)
    const ch = await opened()
    await ch.live()
    expect(ch.tried).toMatchObject([{ body: "ship it", id: "a" }])
  })
})

describe("a send that fails at once while the connection is up (#3658)", () => {
  test("is tried again after pauses that grow to a minute", async () => {
    const ch = await opened()
    await ch.live(offline)
    await ch.say("ship it")
    const at: number[] = []
    let seen = 0
    for (let s = 0; s <= 300; s++) {
      if (ch.tried.length > seen) at.push(s)
      seen = ch.tried.length
      await ch.pass(1_000)
    }
    expect(at).toEqual([0, 2, 6, 14, 30, 62, 122, 182, 242])
    expect(ch.tried).toHaveLength(10)
    expect(new Set(ch.tried.map((x) => x.id)).size).toBe(1)
  })

  test("goes at once when the connection comes back, however long the pause had become", async () => {
    const ch = await opened()
    await ch.live(offline)
    await ch.say("ship it")
    await ch.pass(2_000)
    for (let s = 0; s < 130; s++) await ch.pass(1_000)
    const before = ch.tried.length
    await ch.away()
    await ch.pass(1_000)
    expect(ch.tried).toHaveLength(before)
    await ch.live()
    expect(ch.tried).toHaveLength(before + 1)
    expect([...ch.relay.values()]).toEqual(["ship it"])
  })

  test("one too old to go by itself doesn't slow down a new one", async () => {
    kept.set(ROWS, JSON.stringify({ [`${me}\nold`]: { key: 1, where: general, text: "old", at: NOW - 51 * 60_000, failed: "offline", id: "old" } }))
    await restoreUnsent(null, storage)
    const ch = await opened()
    await ch.live(offline)
    for (let s = 0; s < 63; s++) await ch.pass(1_000)
    expect(ch.tried).toEqual([])
    await ch.say("ship it")
    ch.answers(ch.land)
    await ch.pass(2_000)
    expect([...ch.relay.values()]).toEqual(["ship it"])
  })

  test("deleting the one that kept failing doesn't leave its long pause to the next", async () => {
    const ch = await opened()
    await ch.live(offline)
    await ch.say("ship it")
    for (let s = 0; s < 63; s++) await ch.pass(1_000)
    await ch.discard(unsentIn(me)[0]?.key ?? 0)
    await ch.say("and the notes")
    ch.answers(ch.land)
    await ch.pass(2_000)
    expect([...ch.relay.values()]).toEqual(["and the notes"])
  })

  test("another message that fails doesn't put off one that was waiting", async () => {
    const ch = await opened()
    await ch.live(offline)
    await ch.say("ship it")
    for (let s = 0; s < 119; s++) await ch.pass(1_000)
    await ch.say("and the notes")
    const other = unsentIn(me).find((p) => p.text === "and the notes")
    expect(ch.tried.filter((x) => x.id === other?.id)).toHaveLength(2)
    await ch.discard(other?.key ?? 0)
    ch.answers(ch.land)
    for (let s = 0; s < 2; s++) await ch.pass(1_000)
    expect([...ch.relay.values()]).toEqual([])
    await ch.pass(1_000)
    expect([...ch.relay.values()]).toEqual(["ship it"])
  })

  test("a lead that comes and goes doesn't hurry a message for the relay", async () => {
    const ch = await opened()
    await ch.live(offline)
    await ch.say("ship it")
    for (let s = 0; s < 63; s++) await ch.pass(1_000)
    const before = ch.tried.length
    for (const up of [true, false, true, false]) {
      await ch.lead(up)
      await ch.pass(1_000)
    }
    expect(ch.tried).toHaveLength(before)
  })

  test("a message that got through starts the pauses over for the next one", async () => {
    const ch = await opened()
    await ch.live(offline)
    await ch.say("ship it")
    for (let s = 0; s < 70; s++) await ch.pass(1_000)
    ch.answers(ch.land)
    for (let s = 0; s < 60; s++) await ch.pass(1_000)
    expect([...ch.relay.values()]).toEqual(["ship it"])
    ch.answers(offline)
    const before = ch.tried.length
    await ch.say("and the notes")
    for (let s = 0; s < 7; s++) await ch.pass(1_000)
    expect(ch.tried).toHaveLength(before + 4)
  })
})

describe("a message that couldn't be sent, then typed again", () => {
  test("arrives once when the connection is back", async () => {
    const ch = await opened()
    await ch.say("ship it")
    await ch.say(" ship it ")
    await ch.live()
    await ch.pass(60_000)
    expect([...ch.relay.values()]).toEqual(["ship it"])
  })

  test("arrives once when it is typed again while the first is being resent", async () => {
    const ch = await opened()
    await ch.say("ship it")
    const { promise, reject } = Promise.withResolvers<number>()
    await ch.live(() => promise)
    expect(unsentIn(me).map((p) => p.failed)).toEqual([undefined])
    ch.answers(ch.land)
    await ch.say("ship it")
    await act(async () => reject(new Error("offline")))
    await ch.pass(60_000)
    expect([...ch.relay.values()]).toEqual(["ship it"])
  })

  test("a discarded one never goes", async () => {
    const ch = await opened()
    await ch.say("ship it")
    await ch.discard(unsentIn(me)[0]?.key ?? 0)
    await ch.live()
    await ch.pass(60_000)
    expect(ch.tried).toHaveLength(1)
    expect(ch.relay.size).toBe(0)
  })

  test("in a doc, the first line goes and the second leaves the doc", async () => {
    const ch = await opened()
    const out: string[] = []
    const off = onTakeOut((id) => void out.push(id))
    await ch.say("ship it", { block: { th: "th1", id: "b1" } })
    await ch.say("ship it", { block: { th: "th1", id: "b2" } })
    off()
    expect(out).toEqual(["b2"])
    await ch.live()
    await ch.pass(60_000)
    expect([...ch.relay.values()]).toEqual(["ship it"])
    expect(ch.tried.at(-1)?.block).toBe("b1")
  })

  test("the same words in another place, another thread, or after the first landed are their own message", async () => {
    const ch = await opened()
    await ch.say("ship it")
    await ch.say("ship it", {}, { kind: "room", room: "ops" })
    await ch.say("ship it", { inThread: 7 })
    expect(unsentIn(me)).toHaveLength(3)
    await ch.live()
    await ch.pass(60_000)
    await ch.say("ship it")
    expect(ch.relay.size).toBe(4)
  })

  test("the same words sent twice in a row, neither failed, are two messages", async () => {
    const ch = await opened()
    await ch.live()
    await ch.say("+1")
    await ch.say("+1")
    expect([...ch.relay.values()]).toEqual(["+1", "+1"])
  })

  const reloadedMidResend = async (ms: number) => {
    await restoreUnsent(null, storage)
    const before = await opened()
    await before.say("ship it")
    const { promise, reject } = Promise.withResolvers<number>()
    await before.live(() => promise)
    expect(before.tried).toHaveLength(2)
    const onDisk = new Map(kept)
    await act(async () => root?.unmount())
    await act(async () => reject(new Error("page closed")))
    for (const [k, v] of onDisk) kept.set(k, v)
    jest.advanceTimersByTime(ms)
    await restoreUnsent(null, storage)
    expect(unsentIn(me)).toMatchObject([{ text: "ship it", first: NOW, resend: true }])
    return { id: before.tried[0]?.id, ch: await opened() }
  }

  test("after a reload in the middle of a resend, it still goes under its first id", async () => {
    const { id, ch } = await reloadedMidResend(60_000)
    await ch.say("ship it")
    expect(ch.tried.map((t) => t.id)).toEqual([id])
    expect(unsentIn(me)).toHaveLength(1)
  })

  test("after a reload in the middle of a resend and past its 50 minutes, the new one is its own message and the old one stays", async () => {
    const { id, ch } = await reloadedMidResend(61 * 60_000)
    await ch.live()
    await ch.say("ship it")
    await ch.pass(60_000)
    expect(ch.tried).toHaveLength(1)
    expect(ch.tried[0]?.id).not.toBe(id)
    expect(unsentIn(me).map((p) => p.id)).toContain(id)
  })

  test("one too old to send itself waits for Retry, and the new one goes on its own", async () => {
    const ch = await opened()
    await ch.say("ship it")
    await ch.pass(51 * 60_000)
    await ch.live()
    await ch.say("ship it")
    await ch.pass(60_000)
    expect([...ch.relay.values()]).toEqual(["ship it"])
    expect(unsentIn(me).filter((p) => p.failed !== undefined)).toHaveLength(1)
  })
})

describe("one message, one record (#3603)", () => {
  const image: Upload = { name: "board.png", mime: "image/png", data: "iVBORw0KGgo=" }
  const slow = (refuses = false) => {
    const rows = new Map<string, unknown>()
    const steps: string[] = []
    const waits: (() => void)[] = []
    const change = async (what: string, act: () => void, signal?: AbortSignal) => {
      steps.push(what)
      await new Promise<void>((done, fail) => {
        waits.push(done)
        signal?.addEventListener("abort", () => fail(new Error("called off")))
      })
      if (refuses) throw new Error("QuotaExceededError")
      act()
    }
    const shelf: RecordShelf = {
      all: async () => [...rows],
      put: (owner, row, _box, signal) => change("put", () => void rows.set(`${owner}\n${row.id}`, structuredClone(row)), signal),
      drop: (owner, id) => change("drop", () => void rows.delete(`${owner}\n${id}`)),
      tidy: async () => {},
      clear: () => change("clear", () => rows.clear()),
    }
    return { shelf, rows, steps, saved: () => act(async () => waits.splice(0).forEach((done) => done())) }
  }
  test("is noted at once, and goes out only when it is on disk with its pictures", async () => {
    const { shelf, rows, steps, saved } = slow()
    await restoreUnsent(shelf, storage)
    const ch = await opened()
    await ch.live()
    await ch.say("see the board", { images: [image], box: { key: "k" } })
    expect(ch.tried.length).toBe(0)
    expect(notes()).toEqual([expect.stringContaining("see the board")])
    await saved()
    expect(notes()).toEqual([])
    expect(ch.tried).toMatchObject([{ body: "see the board", imgs: 1 }])
    await saved()
    expect(steps).toEqual(["put", "drop"])
    expect(rows.size).toBe(0)
  })

  test("a quit in the middle of the send brings it back with its pictures, under the same id", async () => {
    const { shelf, rows, saved } = slow()
    await restoreUnsent(shelf, storage)
    const ch = await opened()
    await ch.live(() => new Promise(() => {}))
    await ch.say("see the board", { images: [image] })
    await saved()
    const id = ch.tried[0]?.id
    expect(rows.size).toBe(1)
    await act(async () => root?.unmount())
    await restoreUnsent(shelf, storage)
    const after = await opened()
    await after.live()
    await saved()
    expect(after.tried).toMatchObject([{ body: "see the board", id, imgs: 1 }])
  })

  test("a disk that refuses it still sends it, and the note stays until Retry gets it through", async () => {
    const { shelf, saved } = slow(true)
    await restoreUnsent(shelf, storage)
    const ch = await opened()
    await ch.live(offline)
    await ch.say("ship it")
    await saved()
    expect(ch.tried.length).toBeGreaterThan(0)
    expect(notes()).toEqual([expect.stringContaining("ship it")])
    ch.answers(ch.land)
    await ch.retry()
    await saved()
    await saved()
    expect(new Set(ch.tried.map((x) => x.id)).size).toBe(1)
    expect(notes()).toEqual([])
  })

  test("taken away during the send, a refusal never puts it back into the box", async () => {
    const { shelf, saved } = slow()
    await restoreUnsent(shelf, storage)
    const ch = await opened()
    let refuse = () => {}
    await ch.live(() => new Promise((_, no) => void (refuse = () => no(Object.assign(new Error("too long"), { _tag: "Rejected" })))))
    const box = composerKey("kiwi", general)
    await ch.say("for maya", { box: { key: box } })
    await saved()
    expect(ch.tried).toHaveLength(1)
    forgetUnsent(me)
    await act(async () => refuse())
    expect(drafts.get(box)).toBeUndefined()
    expect(unsentIn(me)).toEqual([])
  })

  test("a held line whose record is gone is not posted", async () => {
    const { shelf, saved } = slow()
    spies.push(spyOn(drafts, "isSaved").mockImplementation(() => true))
    spies.push(spyOn(attached, "isSaved").mockImplementation(async () => true))
    await restoreUnsent(shelf, storage)
    const ch = await opened()
    await ch.live()
    const held = openedRun("kiwi")?.hold?.(general, "see the board", { block: { th: "", id: "b1" }, images: [image] })
    await saved()
    await ch.discard(unsentIn(me)[0]!.key)
    await saved()
    await saved()
    expect(unsentIn(me)).toEqual([])
    await ch.say("see the board", { block: { th: "th1", id: "b1" }, ...(held ? { held: held.id } : {}) })
    await saved()
    expect(ch.tried).toEqual([])
  })

  test("Retry and a held doc line replace their record, they never leave a gap or a second one", async () => {
    const { shelf, steps, saved } = slow()
    await restoreUnsent(shelf, storage)
    const ch = await opened()
    await ch.live(offline)
    const held = openedRun("kiwi")?.hold?.(general, "see the board", { block: { th: "", id: "b1" }, images: [image] })
    await saved()
    await ch.say("see the board", { block: { th: "th1", id: "b1" }, ...(held ? { held: held.id } : {}) })
    await saved()
    await saved()
    expect(ch.tried.every((x) => x.id === held?.id)).toBe(true)
    expect(unsentIn(me)).toHaveLength(1)
    await ch.retry()
    await saved()
    expect(new Set(steps)).toEqual(new Set(["put"]))
  })

  test("a reply to a message that isn't out yet still knows it after a restart, and finds it once it is", async () => {
    const { shelf, saved } = slow()
    await restoreUnsent(shelf, storage)
    const ch = await opened()
    await ch.live(offline)
    turnsNow = [taken("the-first-one")]
    await ch.lead(false)
    const target = leadTurns.localSeq({ id: "the-first-one", from: "jow" })
    await ch.say("and the notes", { replyTo: target })
    await saved()
    await saved()
    await act(async () => root?.unmount())
    await restoreUnsent(shelf, storage)
    expect(unsentIn(me)).toMatchObject([{ text: "and the notes", replyId: "the-first-one", replyFrom: "jow" }])

    const after = await opened()
    await after.arrived({ v: 1, id: "the-first-one", seq: 5, from: "jow", pk: "pk-jow", sigOk: true, kind: "msg", body: "ship it", ts: NOW, rts: NOW } as Wire)
    await after.retry()
    expect(unsentIn(me)).toMatchObject([{ text: "and the notes", replyTo: 5 }])
  })

  test("a restored reply doesn't take the turn of somebody else with the same id for its target, neither its number nor its end (#3669)", async () => {
    const mine = { ...taken("same-id"), copy: { state: "published", seq: 8 } } as const
    const posted: SendOptions[] = []
    for (const turn of [mine, { ...mine, session: "withdrawn", copy: { state: "none" } } as const]) {
      posted.length = 0
      turnsNow = [turn]
      const ch = await opened()
      await ch.live(async (body, opts) => (posted.push(opts), ch.land(body, opts)))
      await act(async () => {
        void openedRun("kiwi")
          ?.post(general, "thanks", { replyId: "same-id", replyFrom: "atlas" })
          .catch(() => {})
      })
      await ch.pass(5_000)
      expect(posted).toEqual([])
      await ch.arrived({ v: 1, id: "same-id", seq: 9, from: "atlas", pk: "pk-atlas", sigOk: true, kind: "msg", body: "Shipped.", ts: NOW, rts: NOW } as Wire)
      expect(posted).toMatchObject([{ re: [9], to: ["atlas"] }])
      await act(async () => root?.unmount())
      root = null
    }
  })

  test("a reply whose record is written only after the channel closed goes to nobody and stays (#3669)", async () => {
    const { shelf, steps, saved } = slow()
    await restoreUnsent(shelf, storage)
    turnsNow = [taken("the-target")]
    const ch = await opened()
    await ch.live()
    await ch.say("thanks", { replyTo: leadTurns.localSeq({ id: "the-target", from: "jow" }) })
    expect(steps).toContain("put")
    expect(ch.tried).toEqual([])
    await act(async () => root?.unmount())
    root = null
    await saved()
    await ch.pass(70_000)
    expect(ch.tried).toEqual([])
    expect(unsentIn(me)).toMatchObject([{ text: "thanks", failed: "Couldn't send", replyId: "the-target", replyFrom: "jow" }])
  })

  test("a retry of one that another window sent or deleted goes to nobody, neither the channel nor the orchestrator's computer (#3688)", async () => {
    const rows = new Map<string, unknown>()
    const shelf: RecordShelf = {
      all: async () => [...rows],
      put: () => new Promise(() => {}),
      drop: async () => {},
      tidy: async () => {},
      clear: async () => {},
    }
    for (const direct of [true, false]) {
      askedLead.length = 0
      kept.delete("kiwi:unsent:gone:a")
      rows.set(`${me}\na`, { key: 1, where: general, text: "ship it", at: NOW, id: "a", failed: "no answer", byHand: true, ...(direct ? { direct: true } : {}) })
      await restoreUnsent(shelf, storage)
      const ch = await opened()
      await ch.live()
      kept.set("kiwi:unsent:gone:a", JSON.stringify({ id: "elsewhere", at: NOW }))
      expect(unsentIn(me)).toHaveLength(1)
      await ch.retry()
      await ch.pass(0)
      expect([askedLead, ch.tried, unsentIn(me)]).toEqual([[], [], []])
      await act(async () => root?.unmount())
    }
  })

  test("a message deleted, or taken back into the box, while it waits its turn is not sent", async () => {
    const { shelf, saved } = slow()
    await restoreUnsent(shelf, storage)
    const ch = await opened()
    let land: (seq: number) => void = () => {}
    await ch.live(() => new Promise((ok) => (land = ok)))
    await ch.say("one")
    await ch.say("two")
    await ch.say("three")
    await saved()
    await saved()
    expect(ch.tried.map((x) => x.body)).toEqual(["one"])
    const of = (text: string) => unsentIn(me).find((p) => p.text === text)
    await ch.discard(of("two")?.key ?? 0)
    const back: string[] = []
    void returnUnsent(me, of("three")?.id ?? "", "taken back", () => void back.push("three"))
    await saved()
    await saved()
    ch.answers(ch.land)
    await act(async () => land(1))
    await saved()
    expect(ch.tried.map((x) => x.body)).toEqual(["one"])
    expect(back).toEqual(["three"])
  })

  test("a held line goes out from Home under its own id, with its reply and its pictures, and is settled there", async () => {
    const { shelf, rows, saved } = slow()
    await restoreUnsent(shelf, storage)
    const ch = await opened()
    await ch.live()
    const held = openedRun("kiwi")?.hold?.(general, "see the board", { block: { th: "", id: "b1" }, images: [image], replyTo: 7 })
    await saved()
    await ch.home()
    const media = { imgs: [{ name: "board.png", mime: "image/png", ref: { id: "b".repeat(32), key: "k".repeat(43), size: 4 } }], files: [] }
    await ch.say("see the board", { block: { th: "th1", id: "b1" }, replyTo: 7, media, ...(held ? { held: held.id } : {}) })
    await saved()
    await saved()
    await saved()
    expect(ch.tried).toMatchObject([{ body: "see the board", id: held?.id, block: "b1", imgs: 1 }])
    expect(rows.size).toBe(0)
  })

  test("a held line that can't go from Home stays under its id with Retry, and its record is not made twice", async () => {
    const { shelf, rows, saved } = slow()
    await restoreUnsent(shelf, storage)
    const ch = await opened()
    await ch.live(offline)
    const held = openedRun("kiwi")?.hold?.(general, "see the board", { block: { th: "", id: "b1" }, images: [image] })
    await saved()
    await ch.home()
    await ch.say("see the board", { block: { th: "th1", id: "b1" }, ...(held ? { held: held.id } : {}) })
    await saved()
    await saved()
    expect(rows.size).toBe(1)
    expect(unsentIn(me)).toMatchObject([{ id: held?.id, failed: "offline" }])
  })

  test("a message written from Home is on disk before it goes out (#3660)", async () => {
    const { shelf, rows, saved } = slow()
    await restoreUnsent(shelf, storage)
    const ch = await opened()
    await ch.live()
    await ch.home()
    await ch.say("see the board", { images: [image], replyTo: 7 })
    expect([ch.tried.length, rows.size]).toEqual([0, 0])
    ch.answers(() => new Promise(() => {}))
    await saved()
    expect([...rows.values()]).toMatchObject([{ text: "see the board", replyTo: 7, images: [image] }])
    expect(ch.tried).toMatchObject([{ body: "see the board", id: unsentIn(me)[0]?.id, imgs: 1 }])
  })

  test("after a failed send from Home and a restart it still has its reply, its thread and its pictures, and Retry sends them (#3660)", async () => {
    const { shelf, rows, saved } = slow()
    await restoreUnsent(shelf, storage)
    const ch = await opened()
    await ch.live(offline)
    await ch.home()
    await ch.say("see the board", { images: [image], replyTo: 7, inThread: 5 })
    await saved()
    await saved()
    const whole = { text: "see the board", replyTo: 7, inThread: 5, images: [image], failed: "offline" }
    expect(unsentIn(me)).toMatchObject([whole])
    const id = unsentIn(me)[0]?.id
    ;(await quit())()
    await restoreUnsent(shelf, storage)
    expect(unsentIn(me)).toMatchObject([{ ...whole, id }])
    const after = await opened()
    const re: SendOptions["re"][] = []
    await after.live((body, opts) => {
      re.push(opts.re)
      return after.land(body, opts)
    })
    await after.retry()
    await saved()
    await saved()
    expect(after.tried).toMatchObject([{ body: "see the board", id, imgs: 1 }])
    expect(re).toEqual([[7]])
    await saved()
    expect(rows.size).toBe(0)
  })

  test("a member who left meanwhile sends nothing from Home and leaves no record", async () => {
    const { shelf, rows, saved } = slow()
    await restoreUnsent(shelf, storage)
    const ch = await opened()
    await ch.live()
    const held = openedRun("kiwi")?.hold?.(general, "for maya", { block: { th: "", id: "b1" }, images: [image] })
    await saved()
    await ch.home()
    await forgetUnsent(me)
    await saved()
    await ch.say("for maya", { block: { th: "th1", id: "b1" }, ...(held ? { held: held.id } : {}) })
    await ch.say("and another")
    await saved()
    expect(ch.tried).toEqual([])
    expect([rows.size, unsentIn(me).length]).toEqual([0, 0])
  })

  describe("pictures that can't be read", () => {
    const lost = async () => {
      const disk = slow()
      disk.rows.set(`${me}\nx`, { key: 1, where: general, text: "see the board", at: NOW, id: "x", images: null })
      await restoreUnsent(disk.shelf, storage)
      const ch = await opened()
      await ch.live()
      await disk.saved()
      await disk.saved()
      expect(ch.tried).toEqual([])
      expect(unsentIn(me)).toMatchObject([{ id: "x", lostImages: true, byHand: true }])
      return { ...disk, ch }
    }

    test("sent without them only when that is written down; until then the row is being prepared", async () => {
      const { rows, ch, saved } = await lost()
      await ch.retry()
      expect(ch.tried).toEqual([])
      expect(unsentIn(me)).toMatchObject([{ id: "x", byHand: true }])
      expect(unsentIn(me)[0]?.failed).toBeUndefined()
      await saved()
      expect(rows.get(`${me}\nx`)).not.toHaveProperty("images")
      await saved()
      await saved()
      expect(ch.tried).toMatchObject([{ body: "see the board", id: "x", imgs: 0 }])
    })

    test("when it can't be written nothing goes out, and the choice stays", async () => {
      const { ch } = await lost()
      await ch.retry()
      await ch.pass(3_000)
      await ch.pass(0)
      expect(ch.tried).toEqual([])
      expect(unsentIn(me)).toMatchObject([{ id: "x", lostImages: true, failed: expect.any(String) }])
    })
  })

  describe("nothing can be saved", () => {
    const box = composerKey("kiwi", general)
    const full = async () => {
      const { shelf, saved } = slow(true)
      const refuses = () => {
        throw new Error("QuotaExceededError")
      }
      await restoreUnsent(shelf, { ...storage, length: 0, setItem: refuses })
      drafts.delete(box)
      attached.delete(box)
      takeReturned(box)
      return { ch: await opened(), saved }
    }

    test("the words and pictures are back in the box while it goes out, and leave it when it has arrived", async () => {
      const { ch, saved } = await full()
      const arrives = Promise.withResolvers<number>()
      await ch.live(() => arrives.promise)
      await ch.say("see the board", { images: [image], box: { key: box } })
      await saved()
      expect([drafts.get(box), attached.get(box)]).toEqual(["see the board", [image]])
      expect(ch.tried).toHaveLength(1)
      await act(async () => arrives.resolve(1))
      expect([drafts.get(box), attached.has(box)]).toEqual(["", false])
    })

    test("one that didn't go leaves no row and is never sent by itself; sent again unchanged it keeps its id", async () => {
      const { ch, saved } = await full()
      await ch.live(offline)
      await ch.say("ship it", { box: { key: box } })
      await saved()
      await ch.pass(60_000)
      expect(ch.tried).toHaveLength(1)
      expect(unsentIn(me)).toEqual([])
      expect(drafts.get(box)).toBe("ship it")
      ch.answers(ch.land)
      drafts.set(box, "")
      await ch.say("ship it", { box: { key: box } })
      await saved()
      await saved()
      expect(ch.tried).toHaveLength(2)
      expect(ch.tried[1]?.id).toBe(ch.tried[0]?.id)
      expect(drafts.get(box)).toBe("")
    })

    test("what was typed over it is the person's own and stays when the first one arrives", async () => {
      const { ch, saved } = await full()
      const arrives = Promise.withResolvers<number>()
      await ch.live(() => arrives.promise)
      await ch.say("ship it", { box: { key: box } })
      await saved()
      takeReturned(box)
      drafts.set(box, "ship it tomorrow")
      await act(async () => arrives.resolve(1))
      expect(drafts.get(box)).toBe("ship it tomorrow")
    })

    test("and when the first one fails after that, it stays as a row with Retry: neither text is lost", async () => {
      const { ch, saved } = await full()
      const fails = Promise.withResolvers<number>()
      await ch.live(() => fails.promise)
      await ch.say("ship it", { box: { key: box } })
      await saved()
      takeReturned(box)
      drafts.set(box, "and the notes")
      await act(async () => fails.reject(new Error("offline")))
      expect(drafts.get(box)).toBe("and the notes")
      expect(unsentIn(me)).toMatchObject([{ text: "ship it", failed: "offline" }])
    })

    test("with other words in the box already they stay, and the person hears that this one isn't saved", async () => {
      const { ch, saved } = await full()
      const said = spyOn(toasts, "announce").mockImplementation(() => {})
      spies.push(said)
      await ch.live(() => new Promise(() => {}))
      await ch.say("ship it", { box: { key: box } })
      drafts.set(box, "and the notes")
      await saved()
      await saved()
      expect(drafts.get(box)).toBe("and the notes")
      expect(unsentIn(me)).toMatchObject([{ text: "ship it" }])
      expect(said.mock.calls.map(([words]) => words)).toEqual([t("live.unsent.only.here")])
    })

    test("no answer from the orchestrator's computer: the box keeps it, and it is called not confirmed", async () => {
      const { ch, saved } = await full()
      const said = spyOn(toasts, "announce").mockImplementation(() => {})
      spies.push(said)
      await ch.say("ship it", { box: { key: box }, direct: true })
      await saved()
      await saved()
      expect(drafts.get(box)).toBe("ship it")
      expect(said.mock.calls.map(([words]) => words)).toEqual([t("live.unsent.not.kept"), t("live.unsent.unsure.in.box")])
    })

    test("an answer never goes into the box without what it answers: it stays a line, also when it is refused later", async () => {
      const { ch, saved } = await full()
      const refused = Promise.withResolvers<number>()
      await ch.live(() => refused.promise)
      await ch.say("ship it", { box: { key: box }, replyTo: 7 })
      await saved()
      expect(drafts.get(box) ?? "").toBe("")
      drafts.set(box, "typed meanwhile")
      await act(async () => refused.reject(Object.assign(new Error("too long"), { _tag: "Rejected" })))
      await saved()
      expect(drafts.get(box)).toBe("typed meanwhile")
      expect(unsentIn(me)).toMatchObject([{ text: "ship it", replyTo: 7, failed: "too long", byHand: true }])
    })

    test("a refusal leaves it in the box once, nothing in the stash", async () => {
      const { ch, saved } = await full()
      await ch.live(() => Promise.reject(Object.assign(new Error("too long"), { _tag: "Rejected" })))
      await ch.say("ship it", { box: { key: box } })
      await saved()
      expect(drafts.get(box)).toBe("ship it")
      expect([...kept.keys()].filter((k) => k.startsWith("kiwi:stash:"))).toEqual([])
      expect(unsentIn(me)).toEqual([])
    })
  })

  describe("little room is left", () => {
    const box = composerKey("kiwi", general)
    const long = "a long thought ".repeat(20).trim()
    const refused = () => Promise.reject(Object.assign(new Error("too long"), { _tag: "Rejected" }))
    const stashed = () => linesNow(box).map((line) => line.text)
    const wireOf = (seq: number) => ({ v: 1, id: `w${seq}`, seq, from: "atlas", pk: "pk-atlas", sigOk: true, kind: "msg", body: "Shipped.", ts: NOW, rts: NOW }) as Wire
    const tight = async (hasRoom = false) => {
      const disk = slow()
      await restoreUnsent(disk.shelf, storage)
      drafts.set(box, "")
      attached.delete(box)
      forgetStashes()
      takeReturned(box)
      spies.push(spyOn(drafts, "isSaved").mockImplementation((key) => hasRoom || (drafts.get(key) ?? "").length <= 200))
      if (!hasRoom)
        spies.push(
          spyOn(storage, "setItem").mockImplementation((k: string, v: string) => {
            if (v.length > 200) throw new Error("QuotaExceededError")
            kept.set(k, v)
          })
        )
      const ch = await opened()
      await ch.live(refused)
      return { ...disk, ch }
    }
    const refuse = async ({ ch, saved }: Awaited<ReturnType<typeof tight>>, extras: SendExtras = {}, typed = "") => {
      await ch.say(long, { box: { key: box }, ...extras })
      if (typed) drafts.set(box, typed)
      for (let i = 0; i < 4; i++) await saved()
    }

    test.each(["", "and the notes"])("a refused message stays as a line that is on the disk when the box or the stash can't be saved (typed: %j)", async (typed) => {
      const disk = await tight()
      await refuse(disk, {}, typed)
      expect([...disk.rows.values()]).toMatchObject([{ text: long, failed: "too long", byHand: true }])
      expect(unsentIn(me)).toMatchObject([{ text: long, failed: "too long", byHand: true }])
      expect([drafts.get(box) ?? "", stashed()]).toEqual([typed, []])
    })

    test.each(["", "and the notes"])("with room the words go back and the line goes (typed: %j)", async (typed) => {
      const disk = await tight(true)
      await refuse(disk, {}, typed)
      expect([unsentIn(me), disk.rows.size]).toEqual([[], 0])
      expect([drafts.get(box), stashed()]).toEqual(typed ? [typed, [long]] : [long, []])
    })

    test("its pictures stay with it when they can't be saved in the box", async () => {
      spies.push(spyOn(attached, "isSaved").mockImplementation(async () => false))
      const disk = await tight(true)
      await refuse(disk, { images: [image] })
      expect([...disk.rows.values()]).toMatchObject([{ text: long, images: [image], byHand: true }])
      expect([drafts.get(box) ?? "", attached.has(box)]).toEqual(["", false])
    })

    test.each([undefined, { th: "th1", id: "b1" }])("typed on meanwhile, one with a picture stays a line, and nothing goes to the stash (block: %j)", async (block) => {
      const disk = await tight(true)
      await refuse(disk, { images: [image], ...(block ? { block } : {}) }, "and the notes")
      expect([...disk.rows.values()]).toMatchObject([{ text: long, images: [image], failed: "too long", byHand: true }])
      expect([drafts.get(box), stashed()]).toEqual(["and the notes", []])
    })

    test("a reply stays a line when the box is in use, under its own id", async () => {
      const disk = await tight(true)
      await disk.ch.holding({ messages: [wireOf(7)] })
      await refuse(disk, { replyTo: 7 }, "and the notes")
      expect([...disk.rows.values()]).toMatchObject([{ id: disk.ch.tried[0]?.id, text: long, replyTo: 7, byHand: true }])
      expect([drafts.get(box), stashed()]).toEqual(["and the notes", []])
    })

    test("a full stash gives nothing up for it", async () => {
      const disk = await tight(true)
      for (let i = 0; i < 20; i++) stashText(box, `line ${i}`)
      await refuse(disk, {}, "and the notes")
      expect([...disk.rows.values()]).toMatchObject([{ text: long, byHand: true }])
      expect([stashed().length, stashed().at(-1)]).toEqual([20, "line 0"])
    })

    test.each([false, true])("a line in an open document goes back only once it is saved (room: %j)", async (hasRoom) => {
      const disk = await tight(hasRoom)
      const takenOut: string[] = []
      const off = onTakeOut((id) => void takenOut.push(id), "kiwi")
      await refuse(disk, { block: { th: "th1", id: "b1" } })
      off()
      expect([...disk.rows.values()]).toMatchObject(hasRoom ? [] : [{ text: long, failed: "too long", byHand: true }])
      expect([drafts.get(box) ?? "", takenOut]).toEqual(hasRoom ? [long, ["b1"]] : ["", []])
    })

    test("a file added while the returned picture is being saved is never thrown away", async () => {
      const added: Upload = { ...image, name: "added.png" }
      spies.push(
        spyOn(attached, "isSaved").mockImplementation(async () => {
          attached.set(box, [image, added])
          return false
        })
      )
      const disk = await tight(true)
      await refuse(disk, { images: [image] })
      expect([...disk.rows.values()]).toMatchObject([{ text: long, images: [image], byHand: true }])
      expect(attached.get(box)).toEqual([image, added])
    })

    test("a file held for a document is on the disk from the first write, also when a later one fails", async () => {
      const pdf: Upload = { name: "plan.pdf", mime: "application/pdf", data: "cGRm" }
      const { shelf, rows, saved } = slow()
      let isFull = false
      const tightens: RecordShelf = { ...shelf, put: (...row) => (isFull ? Promise.reject(new Error("QuotaExceededError")) : shelf.put(...row)) }
      await restoreUnsent(tightens, storage)
      const ch = await opened()
      await ch.live(offline)
      drafts.set(box, "typed meanwhile")
      const held = openedRun("kiwi")?.hold?.(general, "see the plan", { block: { th: "", id: "b1" }, images: [pdf], box: { key: box } })
      await saved()
      await saved()
      expect([...rows.values()]).toMatchObject([{ id: held?.id, text: "see the plan", images: [pdf] }])
      isFull = true
      await act(async () => void (await held?.giveBack("too long", () => {})))
      await act(async () => root?.unmount())
      await restoreUnsent(tightens, storage)
      expect(unsentIn(me)).toMatchObject([{ id: held?.id, text: "see the plan", images: [pdf] }])
      expect(unsentIn(me)[0]?.lostImages).toBeUndefined()
    })

    test("one held for a document that didn't take it stays too", async () => {
      const disk = await tight()
      const held = openedRun("kiwi")?.hold?.(general, long, { block: { th: "", id: "b1" }, box: { key: box } })
      await disk.saved()
      const back = held?.giveBack("too long", () => {
        throw new Error("placed twice")
      })
      for (let i = 0; i < 4; i++) await disk.saved()
      await back
      expect([...disk.rows.values()]).toMatchObject([{ text: long, failed: "too long", byHand: true }])
      expect(drafts.get(box) ?? "").toBe("")
    })
  })

  test("words the note could save are kept: no box, a row with Retry", async () => {
    const { shelf, saved } = slow(true)
    await restoreUnsent(shelf, storage)
    const box = composerKey("kiwi", general)
    drafts.delete(box)
    const ch = await opened()
    await ch.live(offline)
    await ch.say("ship it", { box: { key: box } })
    await saved()
    expect(drafts.get(box)).toBeUndefined()
    expect(unsentIn(me)).toMatchObject([{ text: "ship it", failed: expect.any(String) }])
  })
})

describe("a line of a doc that was not sent goes back into the message box", () => {
  const box = composerKey("kiwi", general)
  const ref = { id: "b".repeat(32), key: "k".repeat(43), size: 4 }
  const media = { imgs: [{ name: "board.png", mime: "image/png", ref }], files: [{ name: "plan.pdf", mime: "application/pdf", size: 3, pieces: [ref] }] }
  const line = { block: { th: "th1", id: "b1" }, replyTo: 7, media }
  const refused: Answer = () => Promise.reject(new Rejected("too long"))
  const taken: string[] = []
  const said: string[] = []
  let off = () => {}

  beforeEach(() => {
    taken.length = 0
    said.length = 0
    stored.image = () => "cG5n"
    void restoreUnsent(null, storage)
    drafts.delete(box)
    attached.delete(box)
    takeReturned(box)
    chooseReply(box, null)
    off = onTakeOut((id) => void taken.push(id), "kiwi")
    spies.push(spyOn(toasts, "announce").mockImplementation((text: string) => void said.push(text)))
    spies.push(spyOn(drafts, "isSaved").mockImplementation(() => true))
    spies.push(spyOn(attached, "isSaved").mockImplementation(async () => true))
  })
  afterEach(() => {
    off()
    drafts.delete(box)
    attached.delete(box)
    takeReturned(box)
  })

  const failedLine = async (extras: SendExtras = line) => {
    const ch = await opened()
    await ch.live(offline)
    await ch.say("ship it", extras)
    expect(unsentIn(me)).toMatchObject([{ text: "ship it", failed: "offline" }])
    return ch
  }
  const files = [
    { name: "board.png", mime: "image/png", data: "cG5n" },
    { name: "plan.pdf", mime: "application/pdf", data: "cGRm" },
  ]

  test("with Back to draft: words, files and reply are in the box, and sending it again is the same message", async () => {
    const ch = await failedLine()
    const id = unsentIn(me)[0]?.id
    expect(await ch.toDraft()).toBeNull()
    expect(unsentIn(me)).toEqual([])
    expect([drafts.get(box), attached.get(box), replyBack(box)]).toEqual(["ship it", files, 7])
    expect(taken).toEqual(["b1"])
    ch.answers(ch.land)
    await ch.say("ship it", { box: { key: box }, images: files })
    expect(new Set(ch.tried.map((x) => x.id))).toEqual(new Set([id]))
    expect(ch.relay.size).toBe(1)
  })

  test("a reply to a message that never landed keeps its id and its author, so it is found when it lands later", async () => {
    const ch = await opened()
    await ch.live(offline)
    await ch.say("ship it", { block: { th: "th1", id: "b1" }, replyId: "m9", replyFrom: "atlas" })
    await ch.pass(61_000)
    expect(unsentIn(me)).toMatchObject([{ text: "ship it", failed: "offline", replyId: "m9" }])
    expect(await ch.toDraft()).toBeNull()
    expect(takeReturned(box)).toMatchObject({ replyId: "m9", replyFrom: "atlas" })
  })

  const landing = { v: 1, id: "m9", seq: 12, from: "atlas", pk: "pk-atlas", sigOk: true, kind: "msg", body: "Shipped.", ts: NOW, rts: NOW } as Wire
  const backUnlanded = async () => {
    const ch = await opened()
    await ch.live(offline)
    await ch.say("ship it", { block: { th: "th1", id: "b1" }, replyId: "m9", replyFrom: "atlas" })
    await ch.pass(61_000)
    const id = unsentIn(me)[0]?.id
    expect(await ch.toDraft()).toBeNull()
    const wired: SendOptions[] = []
    ch.answers(async (body, opts) => (wired.push(opts), ch.land(body, opts)))
    return { ch, id, wired }
  }

  test("a returned reply to a message that hasn't landed names its author, shows the message once it lands, and goes out as the same message", async () => {
    const { ch, id, wired } = await backUnlanded()
    const chosen = savedReply(box)
    if (chosen?.kind !== "message") throw new Error("no reply came back")
    expect(chosen.to).toMatchObject({ from: "atlas", local: { id: "m9" } })
    chooseReply(box, chosen)
    expect(returnedOnDisk()).toMatchObject([[box, { id, replyId: "m9", replyFrom: "atlas" }]])
    const shown = () => resolved(openedChannel("kiwi")!.messages, numberNow("kiwi", chosen.to, makeActions().numberOf), general)
    expect(shown()).toEqual({ state: "unloaded" })
    await ch.arrived({ ...landing, seq: 11, from: "jow", pk: "pk-jow" })
    expect(shown()).toEqual({ state: "unloaded" })
    await ch.arrived(landing)
    expect(shown()).toMatchObject({ state: "here", m: { seq: 12, from: "atlas" } })
    await ch.say("ship it", { box: { key: box }, replyTo: chosen.to.seq })
    expect(wired).toMatchObject([{ re: [12], cid: id }])
  })

  test("changed to another author's message with the same id, it is saved as that one and goes out as a message of its own", async () => {
    const { ch, id, wired } = await backUnlanded()
    chooseReply(box, savedReply(box))
    chooseReply(box, replyTo({ seq: leadTurns.localSeq({ id: "m9", from: "jow" }), from: "jow", local: { id: "m9", copy: { state: "waiting" } } }))
    const row = returnedOnDisk()[0]?.[1]
    if (!row) throw new Error("nothing is saved")
    chooseReply(box, null)
    giveBackAs(row, box, "ship it", [])
    const after = savedReply(box)
    if (after?.kind !== "message") throw new Error("no reply came back")
    expect(after.to).toMatchObject({ from: "jow", local: { id: "m9" } })
    chooseReply(box, after)
    await ch.arrived({ ...landing, seq: 11, from: "jow", pk: "pk-jow" })
    await ch.say("ship it", { box: { key: box }, replyTo: after.to.seq })
    expect(wired).toMatchObject([{ re: [11] }])
    expect(wired[0]?.cid).not.toBe(id)
  })

  test("once it has landed elsewhere or is deleted, the bar has no name for it, only the number it landed under", async () => {
    const { ch } = await backUnlanded()
    const chosen = savedReply(box)
    if (chosen?.kind !== "message") throw new Error("no reply came back")
    const now = (where: Where, isDeleted = false) => {
      const number = numberNow("kiwi", chosen.to, makeActions().numberOf)
      const messages = openedChannel("kiwi")!.messages.map((m) => (isDeleted ? { ...m, deleted: true as const } : m))
      const at = resolved(messages, number, where)
      return [at.state, number, authorShown(at, chosen.to)]
    }
    expect(now(general)).toEqual(["unloaded", chosen.to.seq, "atlas"])
    await ch.arrived(landing)
    expect(now(general)).toEqual(["here", 12, "atlas"])
    expect(now({ kind: "room", room: "hut" })).toEqual(["elsewhere", 12, undefined])
    expect(now(general, true)).toEqual(["deleted", 12, undefined])
  })

  test("taken away in the box, that reply is no longer sent or saved", async () => {
    const { ch, wired } = await backUnlanded()
    chooseReply(box, savedReply(box))
    chooseReply(box, null)
    expect(savedReply(box)).toBeNull()
    expect(returnedOnDisk()[0]?.[1]).not.toHaveProperty("replyId")
    expect(returnedOnDisk()[0]?.[1]).not.toHaveProperty("replyFrom")
    await ch.arrived(landing)
    await ch.say("ship it", { box: { key: box } })
    expect(wired).toHaveLength(1)
    expect(wired[0]).not.toHaveProperty("re")
  })

  test("a refused Retry does the same and says why", async () => {
    const ch = await failedLine()
    ch.answers(refused)
    await ch.retry()
    expect(unsentIn(me)).toEqual([])
    expect([drafts.get(box), attached.get(box), replyBack(box)]).toEqual(["ship it", files, 7])
    expect(taken).toEqual(["b1"])
    expect(said.at(-1)).toBe(t("chat.drafts.back.composer", { why: "too long" }))
  })

  test("a refused Retry whose picture is gone stays a line with its files, and only Back to draft leaves it out", async () => {
    const ch = await failedLine()
    const id = unsentIn(me)[0]?.id
    stored.image = () => null
    ch.answers(refused)
    await ch.retry()
    expect(unsentIn(me)).toMatchObject([{ id, text: "ship it", replyTo: 7, media, block: line.block, failed: "too long", byHand: true }])
    expect([drafts.get(box) ?? "", attached.has(box), taken]).toEqual(["", false, []])
    expect(await ch.toDraft()).toBeNull()
    expect([drafts.get(box), attached.get(box)]).toEqual(["ship it", files.slice(1)])
  })

  test("a new line typed while the returned one is being saved stays in the box", async () => {
    const ch = await failedLine()
    const saves = Promise.withResolvers<boolean>()
    spies.push(spyOn(attached, "isSaved").mockImplementation(() => saves.promise))
    await ch.toDraft()
    drafts.set(box, "ship it\n")
    edited(box)
    await act(async () => saves.resolve(false))
    expect(unsentIn(me)).toMatchObject([{ text: "ship it", media }])
    expect(drafts.get(box)).toBe("ship it\n")
  })

  test("words, a file or a chosen reply in the box: the line stays and says so, also without files of its own", async () => {
    const ch = await failedLine({ block: { th: "th1", id: "b1" } })
    const stays = async () => {
      expect(await ch.toDraft()).toBe(t("live.unsent.box.in.use"))
      expect(unsentIn(me)).toMatchObject([{ text: "ship it" }])
      expect(taken).toEqual([])
    }
    drafts.set(box, "something new")
    await stays()
    expect([drafts.get(box), linesNow(box)]).toEqual(["something new", []])
    drafts.set(box, "")
    attached.set(box, files)
    await stays()
    expect(attached.get(box)).toEqual(files)
    attached.delete(box)
    chooseReply(box, replyAt(9, "jow"))
    await stays()
    chooseReply(box, null)
    expect(await ch.toDraft()).toBeNull()
    expect(drafts.get(box)).toBe("ship it")
  })

  test("words typed while the line is being written down stay, and so does the line with its files", async () => {
    let gate = Promise.resolve()
    const shelf: RecordShelf = { all: async () => [], put: () => gate, drop: async () => {}, tidy: async () => {}, clear: async () => {} }
    await restoreUnsent(shelf, storage)
    const ch = await failedLine()
    const written = Promise.withResolvers<void>()
    gate = written.promise
    await ch.toDraft()
    expect([drafts.get(box) ?? "", unsentIn(me).length]).toEqual(["", 1])
    drafts.set(box, "typed meanwhile")
    await act(async () => written.resolve())
    expect(unsentIn(me)).toMatchObject([{ text: "ship it", media }])
    expect([drafts.get(box), attached.has(box), linesNow(box), taken]).toEqual(["typed meanwhile", false, [], []])
  })

  test("the line goes only once words and files are saved", async () => {
    const ch = await failedLine()
    const saves = Promise.withResolvers<boolean>()
    const saving = spyOn(attached, "isSaved").mockImplementation(() => saves.promise)
    await ch.toDraft()
    expect([drafts.get(box), unsentIn(me).length, taken]).toEqual(["ship it", 1, []])
    await act(async () => saves.resolve(false))
    expect(unsentIn(me)).toMatchObject([{ text: "ship it", media }])
    expect([drafts.get(box), attached.has(box), taken]).toEqual(["", false, []])
    saving.mockImplementation(async () => true)
    expect(await ch.toDraft()).toBeNull()
    expect(unsentIn(me)).toEqual([])
  })

  const typed = (text: string) => {
    drafts.set(box, text)
    edited(box)
  }

  test("a first try that did arrive isn't sent twice after a character came and went, and its identity is on the disk", async () => {
    const ch = await failedLine()
    const id = unsentIn(me)[0]?.id ?? ""
    ch.relay.set(id, "ship it")
    expect(await ch.toDraft()).toBeNull()
    expect(returnedOnDisk()).toMatchObject([[box, { id, replyTo: 7 }]])
    typed("ship it!")
    typed("ship it")
    ch.answers(ch.land)
    await ch.say("ship it", { box: { key: box }, images: files })
    expect(new Set(ch.tried.map((x) => x.id))).toEqual(new Set([id]))
    expect(ch.relay.size).toBe(1)
    expect(returnedOnDisk()).toEqual([])
  })

  test("changed words go as a message of their own, so they show even when the first try did arrive", async () => {
    const ch = await failedLine()
    const id = unsentIn(me)[0]?.id ?? ""
    ch.relay.set(id, "ship it")
    expect(await ch.toDraft()).toBeNull()
    typed("ship it tomorrow")
    ch.answers(ch.land)
    await ch.say("ship it tomorrow", { box: { key: box }, images: files })
    expect([...ch.relay.values()]).toEqual(["ship it", "ship it tomorrow"])
  })

  test("a reply chosen after that wins over the one the line had, and an emptied box forgets the line", async () => {
    const ch = await opened()
    await ch.live(offline)
    await ch.say("ship it", { block: { th: "th1", id: "b1" }, replyId: "m9", replyFrom: "atlas" })
    await ch.pass(61_000)
    expect(await ch.toDraft()).toBeNull()
    await ch.say("ship it", { box: { key: box }, replyTo: 4 })
    expect(unsentIn(me)).toMatchObject([{ replyTo: 4 }])
    expect([unsentIn(me)[0]?.replyId, unsentIn(me)[0]?.replyFrom]).toEqual([undefined, undefined])
    await act(async () => void changeUnsent(me, () => []))
    drafts.set(box, "")
    await ch.say("again", { block: { th: "th1", id: "b1" }, replyTo: 7 })
    expect(await ch.toDraft()).toBeNull()
    typed("")
    expect(takeReturned(box)).toBeUndefined()
  })

  test("with files, the reply to a message that hasn't landed is still there after the upload", async () => {
    const ch = await opened()
    await ch.live(offline)
    await ch.say("ship it", { block: { th: "th1", id: "b1" }, media, replyId: "m9", replyFrom: "atlas" })
    await ch.pass(61_000)
    expect(await ch.toDraft()).toBeNull()
    let held = ""
    await act(async () => {
      held = openedRun("kiwi")?.hold?.(general, "ship it", { box: { key: box }, images: files, block: { th: "", id: "b2" } }).id ?? ""
    })
    expect(unsentIn(me)).toMatchObject([{ id: held, replyId: "m9", replyFrom: "atlas" }])
    await ch.say("ship it", { held, box: { key: box }, media, block: { th: "th1", id: "b2" } })
    expect(unsentIn(me)).toMatchObject([{ id: held, replyId: "m9", replyFrom: "atlas" }])
  })

  const tia: Where = { kind: "dm", with: "tia" }
  const dmBox = composerKey("kiwi", tia)
  const emptied = () => {
    drafts.delete(dmBox)
    attached.delete(dmBox)
    takeReturned(dmBox)
  }

  test("a direct line keeps its person: when the name isn't theirs any more it says so, and it goes to nobody else", async () => {
    emptied()
    const ch = await opened()
    await ch.live(offline)
    const aim = { pk: "pk-first-tia", person: true }
    await ch.say("just for you", { block: { th: "th1", id: "b1" }, aim }, tia)
    expect(unsentIn(me)).toMatchObject([{ failed: expect.any(String), aim }])
    expect(await ch.toDraft()).toBeNull()
    expect(drafts.get(dmBox)).toBe("just for you")
    expect(said.at(-1)).toBe(t("live.unsent.not.theirs", { name: "tia" }))
    ch.answers(ch.land)
    await ch.say("just for you, tia", { box: { key: dmBox } }, tia)
    expect(unsentIn(me)).toMatchObject([{ text: "just for you, tia", failed: expect.any(String), aim }])
    expect(ch.relay.size).toBe(0)
  })

  test("the notice about that person goes when the box is emptied, and what is typed next is for whoever the chat is with", async () => {
    emptied()
    const ch = await opened()
    await ch.live(offline)
    await ch.say("just for you", { block: { th: "th1", id: "b1" }, aim: { pk: "pk-first-tia", person: true } }, tia)
    expect(await ch.toDraft()).toBeNull()
    const lasts = spyOn(toasts, "announce").mock.calls.at(-1)?.[2]?.lasts
    let isOver = false
    lasts?.until(() => (isOver = true))
    drafts.set(dmBox, "just for")
    edited(dmBox)
    expect(isOver).toBe(false)
    drafts.set(dmBox, "")
    edited(dmBox)
    expect(isOver).toBe(true)
    await ch.say("hello", { box: { key: dmBox } }, tia)
    expect(unsentIn(me).map((p) => [p.text, p.aim])).toEqual([["hello", undefined]])
  })

  const uploading = async () => {
    const aside = { ...answered, id: "m6", seq: 6, body: "between us", to: ["tia"], dm: true } as Wire
    const left = { name: "tia", pk: "pk-first-tia", owner: false, at: 0, active: false, kind: "human" } as const
    const ch = await opened()
    await ch.live(offline)
    await ch.holding({ messages: [aside, answered], state: fold([ops, aside, answered], [...roster, left], NOW) })
    await ch.say("just for you", { block: { th: "th1", id: "b1" }, media, replyTo: 6, aim: { pk: "pk-first-tia", person: true } }, tia)
    const id = unsentIn(me)[0]?.id ?? ""
    expect(await ch.toDraft()).toBeNull()
    const line = { box: { key: dmBox }, images: files, replyTo: 6, block: { th: "", id: "b2" } }
    const upload = async () => {
      let held: ReturnType<NonNullable<NonNullable<ReturnType<typeof openedRun>>["hold"]>> | undefined
      await act(async () => void (held = openedRun("kiwi")?.hold?.(tia, "just for you", line)))
      drafts.set(dmBox, "")
      attached.delete(dmBox)
      return () => act(async () => void (await held?.giveBack("offline", () => said.push("the old way"))))
    }
    return { ch, id, upload }
  }

  test("an upload that fails twice brings person, reply and identity back with the files both times", async () => {
    emptied()
    const { ch, id, upload } = await uploading()
    const failsOnce = async () => {
      const fails = await upload()
      expect(unsentIn(me)).toMatchObject([{ id, replyTo: 6, aim: { pk: "pk-first-tia" } }])
      await fails()
      expect(said).not.toContain("the old way")
      expect(unsentIn(me)).toEqual([])
      expect([drafts.get(dmBox), attached.get(dmBox), replyBack(dmBox)]).toEqual(["just for you", files, 6])
    }
    await failsOnce()
    await failsOnce()
    await upload()
    expect(unsentIn(me)).toMatchObject([{ id, replyTo: 6, aim: { pk: "pk-first-tia" } }])
    expect(ch.relay.size).toBe(0)
  })

  test("with something new in the box by then, the line stays with all its files", async () => {
    emptied()
    const { ch, id, upload } = await uploading()
    const fails = await upload()
    drafts.set(dmBox, "typed meanwhile")
    await fails()
    expect(said.at(-1)).toBe(t("live.unsent.box.in.use"))
    expect(unsentIn(me)).toMatchObject([{ id, text: "just for you", images: files, byHand: true, replyTo: 6, aim: { pk: "pk-first-tia" } }])
    expect([drafts.get(dmBox), linesNow(dmBox)]).toEqual(["typed meanwhile", []])
    drafts.set(dmBox, "")
    expect(await ch.toDraft()).toBeNull()
    expect(attached.get(dmBox)).toEqual(files)
    attached.delete(dmBox)
  })

  test("a refused send of a returned line brings its reply and identity back too", async () => {
    const ch = await failedLine()
    const id = unsentIn(me)[0]?.id
    expect(await ch.toDraft()).toBeNull()
    ch.answers(refused)
    drafts.set(box, "")
    attached.delete(box)
    await ch.say("ship it", { box: { key: box }, images: files, replyTo: 7 })
    expect(unsentIn(me)).toEqual([])
    expect([drafts.get(box), attached.get(box)]).toEqual(["ship it", files])
    expect(takeReturned(box)).toMatchObject({ id, replyTo: 7 })
  })

  test("a reply that was cancelled or changed stays so after a restart, and then it is a message of its own", async () => {
    const ch = await failedLine()
    const id = unsentIn(me)[0]?.id ?? ""
    ch.relay.set(id, "ship it")
    expect(await ch.toDraft()).toBeNull()
    chooseReply(box, replyAt(9, "jow"))
    expect(returnedOnDisk()).toMatchObject([[box, { id, replyTo: 9 }]])
    chooseReply(box, null)
    expect(returnedOnDisk()[0]?.[1].replyTo).toBeUndefined()
    ch.answers(ch.land)
    await ch.say("ship it", { box: { key: box }, images: files })
    expect(ch.relay.size).toBe(2)
  })

  test("a reply changed to a message still on its way is saved as that message, and after a restart it answers it once it has landed", async () => {
    const ch = await failedLine()
    const id = unsentIn(me)[0]?.id ?? ""
    ch.relay.set(id, "ship it")
    expect(await ch.toDraft()).toBeNull()
    chooseReply(box, replyAt(-5, "atlas", { id: "lead-b", copy: { state: "waiting" } }))
    const [, saved] = returnedOnDisk()[0] ?? []
    expect(saved).toMatchObject({ id, replyId: "lead-b", replyFrom: "atlas" })
    expect(saved?.replyTo).toBeUndefined()
    const wired: SendOptions[] = []
    await ch.arrived({ v: 1, id: "lead-b", seq: 12, from: "atlas", pk: "pk-atlas", sigOk: true, kind: "msg", body: "Shipped.", ts: NOW, rts: NOW } as Wire)
    ch.answers(async (body, opts) => (wired.push(opts), ch.land(body, opts)))
    await ch.say("ship it", { box: { key: box }, images: files })
    expect(wired).toMatchObject([{ re: [12] }])
    expect(wired[0]?.cid).not.toBe(id)
  })

  test("when the changed reply can't be saved, the draft keeps its id and person rather than losing them with the reply", async () => {
    const ch = await failedLine()
    const id = unsentIn(me)[0]?.id
    expect(await ch.toDraft()).toBeNull()
    const full = spyOn(storage, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError")
    })
    spies.push(full)
    chooseReply(box, replyAt(9, "jow"))
    expect(returnedOnDisk()).toMatchObject([[box, { id, replyTo: 7 }]])
    expect(replyBack(box)).toBe(9)
  })

  test("a file that is gone is left out and said; one that can't be read right now keeps the line", async () => {
    const ch = await failedLine()
    stored.image = () => {
      throw new Error("no connection")
    }
    expect(await ch.toDraft()).toBe("no connection")
    expect(unsentIn(me)).toMatchObject([{ text: "ship it" }])
    expect(drafts.get(box) ?? "").toBe("")
    stored.image = () => null
    expect(await ch.toDraft()).toBeNull()
    expect(attached.get(box)).toEqual(files.slice(1))
    expect(said.at(-1)).toBe(t("live.unsent.files.left.out"))
  })
})

describe("an answer to a message in a room with its own members, in a task with a document", () => {
  const HUT = "hut00001"
  const place: Where = { kind: "task", task: 9 }
  const box = composerKey("kiwi", place)
  const event = (seq: number, ev: unknown) => ({ v: 1, id: `e${seq}`, seq, from: "jow", pk: "pk-jow", sigOk: true, ts: NOW, kind: "event", body: "", ev }) as Wire
  const log = [
    event(8, { op: "room.create", id: HUT, name: "hut", members: [{ name: "jow", pk: "pk-jow" }] }),
    event(9, { op: "task.add", title: "paint the fence" }),
    { ...answered, id: "m10", seq: 10, body: "only between us", re: [9], room: HUT } as Wire,
  ]
  const note: Upload = { name: "note.txt", mime: "text/plain", data: "aGk=" }
  const picture: Upload = { name: "a.png", mime: "image/png", data: "aGk=" }
  const tooBig = () => Promise.reject(Object.assign(new Error("too long"), { _tag: "Rejected" }))

  const inTask = async (answer: Answer) => {
    drafts.set(box, "")
    attached.delete(box)
    chooseReply(box, null)
    takeReturned(box)
    const stored: string[] = []
    const went: SendOptions[] = []
    const ch = await opened()
    await ch.live((body, opts) => {
      went.push(opts)
      return answer(body, opts)
    })
    await ch.holding({
      messages: log,
      state: { ...fold(log, roster, NOW), docs: new Map([["task:9", "t".repeat(22)]]) },
      ch: { syncMarks: () => new Promise(() => {}), putFileData: async (name: string, mime: string) => (stored.push(name), { name, mime, size: 2, parts: [] }) },
    } as unknown as Partial<channels.ChannelHandle>)
    const say = async (images: Upload[]) => {
      await ch.say("see this", { replyTo: 10, images }, place)
      for (let i = 0; i < 5; i++) await act(async () => void (await import("~/live/stored-files")))
    }
    return { ch, stored, went, say }
  }

  test("a file goes the ordinary way, stored first and next to the picture, as an answer and without a line in the document", async () => {
    const { ch, stored, went, say } = await inTask(async () => 11)
    await say([note, picture])
    expect(stored).toEqual(["note.txt"])
    expect(went).toMatchObject([{ re: [10], files: [{ name: "note.txt" }], imgs: [picture] }])
    expect(went[0]).not.toHaveProperty("block")
    expect(ch.tried).toHaveLength(1)
  })

  test("a picture alone needs no storing", async () => {
    const { stored, went, say } = await inTask(async () => 11)
    await say([picture])
    expect(stored).toEqual([])
    expect(went).toMatchObject([{ re: [10], imgs: [picture] }])
  })

  test("refused, it comes back into the box with its files and what it answers", async () => {
    const { say } = await inTask(tooBig)
    await say([note])
    expect([drafts.get(box), attached.get(box)]).toEqual(["see this", [note]])
    expect(replyBack(box)).toBe(10)
    expect(unsentIn(me)).toEqual([])
  })

  test("refused after another reply was chosen, an answer stays a line and the new choice stays", async () => {
    const { ch, say } = await inTask(async () => {
      chooseReply(box, replyAt(12, "jow"))
      return tooBig()
    })
    await say([note])
    expect(drafts.get(box) ?? "").toBe("")
    expect(replyIn(box)).toMatchObject({ to: { seq: 12 } })
    expect(unsentIn(me)).toMatchObject([{ text: "see this", replyTo: 10, failed: "too long", byHand: true }])
    expect(ch.tried).toHaveLength(1)
  })

  test("refused after a reply was chosen, a plain message with a picture stays a line, not beside that reply", async () => {
    const { ch } = await inTask(async () => {
      chooseReply(box, replyAt(12, "jow"))
      return tooBig()
    })
    await ch.say("just saying", { images: [picture] }, place)
    for (let i = 0; i < 5; i++) await act(async () => void (await import("~/live/stored-files")))
    expect([drafts.get(box) ?? "", attached.get(box)]).toEqual(["", undefined])
    expect(replyIn(box)).toMatchObject({ to: { seq: 12 } })
    expect(unsentIn(me)).toMatchObject([{ text: "just saying", images: [picture], failed: "too long", byHand: true }])
  })

  test("refused with something new in the box, it stays a line that still answers the same message", async () => {
    const { ch, went, say } = await inTask(tooBig)
    drafts.set(box, "typed meanwhile")
    await say([note])
    expect(drafts.get(box)).toBe("typed meanwhile")
    expect(replyIn(box)).toBeNull()
    expect(unsentIn(me)).toMatchObject([{ text: "see this", images: [note], replyTo: 10, failed: "too long", byHand: true }])
    ch.answers(async (_, opts) => (went.push(opts), 11))
    await ch.retry()
    for (let i = 0; i < 5; i++) await act(async () => void (await import("~/live/stored-files")))
    expect(went.at(-1)).toMatchObject({ re: [10], files: [{ name: "note.txt" }] })
  })
})
