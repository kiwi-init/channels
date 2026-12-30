import "~/i18n/en/v2"

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"

import * as members from "@kiwi/channel/store.ts"
import * as channels from "@kiwi/channel/use-channel.ts"
import type { SendOptions } from "@kiwi/core/client.ts"
import { Rejected } from "@kiwi/core/refusals.ts"
import { fold, type ChannelState, type Roster } from "@kiwi/core/state.ts"
import * as secretsModule from "@kiwi/secrets/secrets.ts"
import { OpenMember } from "~/live/channel"
import { HomeMembers } from "~/live/home"
import * as leadTurns from "~/live/lead-turns"
import { openedRun } from "~/live/store"
import { changeUnsent, restoreUnsent, unsentIn } from "~/live/unsent"
import { ownerOf, rowIn } from "~/live/unsent-shelf"
import type { SendExtras, Where } from "~/model"

const jow: Roster[number] = { name: "jow", pk: "pk-jow", owner: true, at: 0, active: true, kind: "human" }
const ana = { name: "ana", pk: "pk-ana", owner: false, at: 0, active: true, kind: "human", xpk: "x-ana" } as Roster[number]
const bot: Roster[number] = { name: "bot", pk: "pk-bot", owner: false, at: 0, active: true, kind: "agent" }
const everyone: Roster = [jow, ana, bot]
const toAna: Where = { kind: "dm", with: "ana" }
const member = { code: "kiwi", identity: { name: "jow", pk: "pk-jow" }, access: { roomId: "room" }, at: 0 } as unknown as members.StoredMember
const me = ownerOf("room", "pk-jow")

const plain = fold([], everyone, 0)
const empty = fold([], [jow], 0)
const own = { id: "d1", name: "d1", createdBy: "jow", at: 0, dm: true, members: [jow, ana].map(({ name, pk }) => ({ name, pk })) }
const roomed = { ...plain, rooms: new Map([...plain.rooms, ["d1", own]]) } as unknown as ChannelState

interface Start {
  state?: ChannelState
  roster?: Roster
  settled?: boolean
  makeDm?: () => Promise<string>
  send?: (opts: SendOptions) => Promise<number>
}

let sent: SendOptions[] = []

function handleOf({ state = plain, roster = everyone, settled = true, makeDm = () => Promise.reject(new Error("offline")), send = async () => 9 }: Start): channels.ChannelHandle {
  const none = async () => {}
  return {
    ch: { syncMarks: () => new Promise(() => {}), makeDm },
    connection: "reconnecting",
    gone: null,
    messages: [],
    reach: [],
    roster,
    rosterIn: settled,
    state,
    online: new Map(),
    asleep: [],
    answered: true,
    isOwner: false,
    requests: [],
    send: (_: string, opts: SendOptions) => {
      sent.push(opts)
      return send(opts)
    },
    refreshRequests: none,
    refreshRoster: none,
    head: 0,
    marks: new Map(),
    pkOf: (name: string) => `pk-${name}`,
    foldFrom: () => state,
    snapshotTooBig: false,
    github: null,
    ready: settled,
    caughtUp: settled,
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
const before = GLOBALS.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
const set = (name: (typeof GLOBALS)[number], value: unknown) => Object.defineProperty(globalThis, name, { configurable: true, writable: true, value })
const spies: { mockRestore: () => void }[] = []
let root: Root | null = null
let start: Start = {}

beforeAll(() => {
  set("localStorage", { length: 0, key: () => null, getItem: () => null, setItem() {}, removeItem() {} })
  set("window", globalThis)
  set("document", { hidden: false, addEventListener() {}, removeEventListener() {} })
  set("IS_REACT_ACT_ENVIRONMENT", true)
})

afterAll(() => {
  for (const [name, was] of before) {
    if (was) Object.defineProperty(globalThis, name, was)
    else Reflect.deleteProperty(globalThis, name)
  }
})

beforeEach(() => {
  sent = []
  void restoreUnsent(null)
  spies.push(spyOn(leadTurns, "useLeadLine").mockImplementation(() => ({ reach: null, reachNow: async () => null, turns: [] }) as unknown as ReturnType<typeof leadTurns.useLeadLine>))
  spies.push(spyOn(channels, "useChannel").mockImplementation(() => handleOf(start)))
  spies.push(spyOn(members, "loadMember").mockImplementation(() => member))
  spies.push(spyOn(secretsModule, "useSecrets").mockImplementation(() => ({ channels: [{ code: "kiwi", access: { roomId: "room" } }] }) as unknown as ReturnType<typeof secretsModule.useSecrets>))
})

afterEach(async () => {
  await act(async () => root?.unmount())
  root = null
  void restoreUnsent(null)
  for (const spy of spies.splice(0)) spy.mockRestore()
})

const shown = {
  "the open channel": () => <OpenMember member={member} view={{ where: null, task: null, thread: null }} />,
  "a channel you just left": () => <HomeMembers />,
}

async function open(how: keyof typeof shown, next: Start): Promise<void> {
  await act(async () => root?.unmount())
  start = next
  root = createRoot(container() as unknown as HTMLElement)
  await act(async () => root?.render(shown[how]()))
}

async function post(where: Where, extras: SendExtras = {}): Promise<unknown> {
  let end: unknown
  await act(async () => {
    end = await openedRun("kiwi")
      ?.post(where, "the plan", extras)
      .catch((err: unknown) => err)
  })
  return end
}

async function retry(): Promise<unknown> {
  let end: unknown
  await act(async () => {
    end = await openedRun("kiwi")
      ?.retry(unsentIn(me)[0]?.key ?? 0)
      .catch((err: unknown) => err)
  })
  return end
}

const ways = () => sent.map((o) => [o.room, o.to, o.dm])

for (const how of ["the open channel", "a channel you just left"] as const)
  describe(`a direct message to a person, from ${how}`, () => {
    const waits: [string, Start, string][] = [
      ["while the channel still loads", { state: empty, roster: [], settled: false }, "the room for direct messages with ana isn't there yet"],
      ["when their room can't be made", { makeDm: () => Promise.reject(new Rejected("no")) }, "the room for direct messages with ana isn't there yet"],
      ["when making their room isn't something the app can do", { makeDm: () => Promise.reject(new Error("no such call: makeDm")) }, "your app has to be updated before it can write to ana"],
      [
        "when their app is too old for a room",
        { roster: [jow, { ...ana, xpk: undefined } as unknown as Roster[number], bot] },
        "ana's app is too old for direct messages like this, it has to be updated first",
      ],
      ["when they have left", { state: empty, roster: [jow] }, "ana isn't in the channel any more"],
    ]
    for (const [when, at, why] of waits)
      test(`waits in the list ${when}, and says why`, async () => {
        await open(how, at)
        expect(await post(toAna)).toBeInstanceOf(Error)
        expect(sent).toEqual([])
        expect(unsentIn(me)).toMatchObject([{ where: toAna, text: "the plan", failed: why }])
      })

    test("goes to their room", async () => {
      await open(how, { state: roomed })
      expect(await post(toAna)).toBe(9)
      expect(ways()).toEqual([["d1", undefined, undefined]])
    })

    test("goes to the room that was made for it", async () => {
      await open(how, { makeDm: async () => "d2" })
      expect(await post(toAna)).toBe(9)
      expect(ways()).toEqual([["d2", undefined, undefined]])
    })

    test("keeps the room it was written for, also when that room isn't loaded later", async () => {
      await open(how, { state: roomed, send: () => Promise.reject(new Error("offline")) })
      await post(toAna)
      expect(unsentIn(me)).toMatchObject([{ dmRoom: "d1", failed: "offline" }])
      sent = []
      await open("the open channel", { state: empty, roster: [], settled: false })
      expect(await retry()).toBe(9)
      expect(ways()).toEqual([["d1", undefined, undefined]])
    })

    test("has its new room on it before it goes out", async () => {
      const seen: unknown[] = []
      const send = () => {
        seen.push(unsentIn(me)[0]?.dmRoom)
        return Promise.reject(new Error("offline"))
      }
      await open(how, { makeDm: async () => "d2", send })
      await post(toAna)
      expect(seen).toEqual(["d2"])
      expect(unsentIn(me)).toMatchObject([{ dmRoom: "d2" }])
    })

    test("stays in the list when the app doesn't know its room yet", async () => {
      await open(how, { state: roomed, send: () => Promise.reject(new Rejected("this app doesn't know a room d1 yet, so it won't send there")) })
      await post(toAna)
      expect(unsentIn(me)).toMatchObject([{ dmRoom: "d1", failed: expect.stringContaining("doesn't know a room d1") }])
    })

    test("to an agent it stays open to the channel, as the app says there", async () => {
      await open(how, {})
      expect(await post({ kind: "dm", with: "bot" })).toBe(9)
      expect(ways()).toEqual([[undefined, ["bot"], true]])
    })
  })

test("a line that waited without a room never goes out open at Retry", async () => {
  await open("the open channel", { makeDm: () => Promise.reject(new Error("offline")) })
  changeUnsent(me, () => [{ key: 1, where: toAna, text: "the plan", at: Date.now(), failed: "offline", id: "send-1" }])
  expect(await retry()).toBeInstanceOf(Error)
  expect(sent).toEqual([])
  expect(unsentIn(me)).toMatchObject([{ id: "send-1", where: toAna, failed: expect.any(String) }])
})

test("a restart keeps the room of a line that waits", () => {
  const row = { key: 1, where: toAna, text: "the plan", at: 1, failed: "offline", id: "send-1", dmRoom: "d1" }
  expect(rowIn(JSON.parse(JSON.stringify(row)))).toEqual(row)
  expect(rowIn({ ...row, dmRoom: 7 })).toBeNull()
})
