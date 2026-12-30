import "~/i18n/en/v2"

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, spyOn, test } from "bun:test"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"

import * as members from "@kiwi/channel/store.ts"
import * as channels from "@kiwi/channel/use-channel.ts"
import type { SendOptions } from "@kiwi/core/client.ts"
import type { Message as Wire } from "@kiwi/core/protocol.ts"
import { fold, type Roster } from "@kiwi/core/state.ts"
import { onTakeOut } from "~/chat/doc/give-back"
import { OpenMember } from "~/live/channel"
import * as leadTurns from "~/live/lead-turns"
import { openedRun } from "~/live/store"
import { restoreUnsent, unsentIn } from "~/live/unsent"
import type { SendExtras, Where } from "~/model"

const NOW = 1_800_000_000_000
const general: Where = { kind: "room", room: "general" }
const roster: Roster = [{ name: "jow", pk: "pk-jow", owner: true, at: 0, active: true, kind: "human" }]
const member = { code: "kiwi", identity: { name: "jow", pk: "pk-jow" }, access: { roomId: "room" }, at: 0 } as unknown as members.StoredMember
const state = fold([], roster, NOW)

type Answer = (body: string, opts: SendOptions) => Promise<number>

function handleOf(connection: "live" | "reconnecting", send: Answer): channels.ChannelHandle {
  const none = async () => {}
  return {
    ch: { syncMarks: () => new Promise(() => {}) },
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

const GLOBALS = ["window", "document", "localStorage", "IS_REACT_ACT_ENVIRONMENT"] as const
const saved = GLOBALS.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
const spies: { mockRestore: () => void }[] = []
const kept = new Map<string, string>()
const storage = { length: 0, key: () => null, getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) }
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

const lineOf = (up: boolean) => ({ reach: up ? { takes: true, images: true } : null, reachNow: async () => null, turns: [] }) as unknown as ReturnType<typeof leadTurns.useLeadLine>

async function opened() {
  const relay = new Map<string, string>()
  const tried: { body: string; id: string | undefined; block: string | undefined }[] = []
  const land: Answer = async (body, opts) => {
    const id = opts.cid ?? `new-${relay.size}`
    if (!relay.has(id)) relay.set(id, body)
    return [...relay.keys()].indexOf(id) + 1
  }
  let answer = offline
  const send: Answer = (body, opts) => {
    tried.push({ body, id: opts.cid, block: opts.block?.id })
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
    discard: (key: number) => act(async () => openedRun("kiwi")?.discard(key)),
    retry: () =>
      act(
        async () =>
          void openedRun("kiwi")
            ?.retry(unsentIn("room")[0]?.key ?? 0)
            .catch(() => {})
      ),
    live: async (next: Answer = land) => {
      answer = next
      handle = handleOf("live", send)
      await draw()
    },
    away: async () => {
      handle = handleOf("reconnecting", send)
      await draw()
    },
    arrived: async (m: Wire) => {
      handle = { ...handleOf("live", send), messages: [m], head: m.seq }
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

describe("a message cut short by a quit, reopened late (#3659)", () => {
  const cut = (ago: number) => {
    kept.set("kiwi:unsent", JSON.stringify({ room: [{ key: 1, where: general, text: "ship it", at: NOW - ago, id: "a" }] }))
    restoreUnsent(storage)
  }

  test("past its 50 minutes it is not confirmed and waits for Retry, also after another restart", async () => {
    cut(51 * 60_000)
    const ch = await opened()
    await ch.live()
    await ch.pass(60_000)
    expect(ch.tried).toEqual([])
    expect(unsentIn("room")).toMatchObject([{ text: "ship it", id: "a", failed: expect.any(String), unsure: true }])
    ;(await quit())()
    restoreUnsent(storage)
    expect(unsentIn("room")).toMatchObject([{ text: "ship it", id: "a", failed: expect.any(String), unsure: true }])

    const after = await opened()
    await after.live()
    await after.retry()
    expect(after.tried).toMatchObject([{ body: "ship it", id: "a" }])
    expect([...after.relay.values()]).toEqual(["ship it"])
  })

  test("goes away for good once the history shows that it arrived", async () => {
    cut(61 * 60_000)
    const ch = await opened()
    await ch.pass(1_000)
    expect(unsentIn("room")).toHaveLength(1)
    await ch.arrived({ v: 1, id: "a", seq: 5, from: "jow", pk: "pk-jow", sigOk: true, kind: "msg", body: "ship it", ts: NOW - 61 * 60_000, rts: NOW - 61 * 60_000 } as Wire)
    expect(unsentIn("room")).toEqual([])
    expect(kept.get("kiwi:unsent")).toBe("{}")
    expect(ch.tried).toEqual([])
  })

  test("one whose 50 minutes run out while there is no connection says so then", async () => {
    cut(40 * 60_000)
    const ch = await opened()
    await ch.pass(9 * 60_000)
    expect(unsentIn("room").map((p) => p.failed)).toEqual([undefined])
    await ch.pass(2 * 60_000)
    expect(unsentIn("room").map((p) => typeof p.failed)).toEqual(["string"])
  })

  test("one still inside its 50 minutes goes by itself", async () => {
    cut(40 * 60_000)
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
    kept.set("kiwi:unsent", JSON.stringify({ room: [{ key: 1, where: general, text: "old", at: NOW - 51 * 60_000, failed: "offline", id: "old" }] }))
    restoreUnsent(storage)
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
    await ch.discard(unsentIn("room")[0]?.key ?? 0)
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
    const other = unsentIn("room").find((p) => p.text === "and the notes")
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
    expect(unsentIn("room").map((p) => p.failed)).toEqual([undefined])
    ch.answers(ch.land)
    await ch.say("ship it")
    await act(async () => reject(new Error("offline")))
    await ch.pass(60_000)
    expect([...ch.relay.values()]).toEqual(["ship it"])
  })

  test("a discarded one never goes", async () => {
    const ch = await opened()
    await ch.say("ship it")
    await ch.discard(unsentIn("room")[0]?.key ?? 0)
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
    expect(unsentIn("room")).toHaveLength(3)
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
    restoreUnsent(storage)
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
    restoreUnsent(storage)
    expect(unsentIn("room")).toMatchObject([{ text: "ship it", first: NOW, resend: true }])
    return { id: before.tried[0]?.id, ch: await opened() }
  }

  test("after a reload in the middle of a resend, it still goes under its first id", async () => {
    const { id, ch } = await reloadedMidResend(60_000)
    await ch.say("ship it")
    expect(ch.tried.map((t) => t.id)).toEqual([id])
    expect(unsentIn("room")).toHaveLength(1)
  })

  test("after a reload in the middle of a resend and past its 50 minutes, the new one is its own message and the old one stays", async () => {
    const { id, ch } = await reloadedMidResend(61 * 60_000)
    await ch.live()
    await ch.say("ship it")
    await ch.pass(60_000)
    expect(ch.tried).toHaveLength(1)
    expect(ch.tried[0]?.id).not.toBe(id)
    expect(unsentIn("room").map((p) => p.id)).toContain(id)
  })

  test("one too old to send itself waits for Retry, and the new one goes on its own", async () => {
    const ch = await opened()
    await ch.say("ship it")
    await ch.pass(51 * 60_000)
    await ch.live()
    await ch.say("ship it")
    await ch.pass(60_000)
    expect([...ch.relay.values()]).toEqual(["ship it"])
    expect(unsentIn("room").filter((p) => p.failed !== undefined)).toHaveLength(1)
  })
})
