import "~/i18n/en/v2"

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { renderToStaticMarkup } from "react-dom/server"

import * as members from "@kiwi/channel/store.ts"
import * as channels from "@kiwi/channel/use-channel.ts"
import type { SendOptions } from "@kiwi/core/client.ts"
import type { Message as Wire } from "@kiwi/core/protocol.ts"
import { Rejected } from "@kiwi/core/refusals.ts"
import { fold, type ChannelState, type Roster } from "@kiwi/core/state.ts"
import { messageSentTo } from "@kiwi/core/state/rooms.ts"
import * as secretsModule from "@kiwi/secrets/secrets.ts"
import { onTakeOut } from "~/chat/doc/give-back"
import { composerKey, drafts, replyBack, takeReturned } from "~/chat/drafts"
import { Unsent } from "~/chat/unsent-line"
import { OpenMember } from "~/live/channel"
import { HomeMembers } from "~/live/home"
import * as leadTurns from "~/live/lead-turns"
import type { Pending } from "~/live/map"
import { openedRun } from "~/live/store"
import { changeUnsent, restoreUnsent, unsentIn } from "~/live/unsent"
import { keyOf, ownerOf, rowIn, type RecordShelf } from "~/live/unsent-shelf"
import { DM_WAITS, type Channel, type DmWaits, type Message, type SendExtras, type Where } from "~/model"
import { ActContext, type Act } from "~/nav"
import { wrote } from "~/words"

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
  messages?: Wire[]
  state?: ChannelState
  roster?: Roster
  settled?: boolean
  makeDm?: () => Promise<string>
  send?: (opts: SendOptions) => Promise<number>
}

let sent: SendOptions[] = []
let bodies: string[] = []

function handleOf({ messages = [], state = plain, roster = everyone, settled = true, makeDm = () => Promise.reject(new Error("offline")), send = async () => 9 }: Start): channels.ChannelHandle {
  const none = async () => {}
  return {
    ch: { syncMarks: () => new Promise(() => {}), makeDm },
    connection: "reconnecting",
    gone: null,
    messages,
    reach: [],
    roster,
    rosterIn: settled,
    state,
    online: new Map(),
    asleep: [],
    answered: true,
    isOwner: false,
    requests: [],
    send: (body: string, opts: SendOptions) => {
      sent.push(opts)
      bodies.push(body)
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
  bodies = []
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
      ["when the app refuses to make their room", { makeDm: () => Promise.reject(new Error("no such call: makeDm")) }, "the room for direct messages with ana isn't there yet"],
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
      expect(sent[0]?.wake).toEqual(["pk-ana"])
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

const left = { ...ana, active: false }
const newAna = { ...ana, pk: "pk-new", xpk: "x-new" } as Roster[number]
const botAna: Roster[number] = { ...bot, name: "ana", pk: "pk-new" }
const line = (more: Partial<Pending> = {}): Pending => ({ key: 1, where: toAna, text: "the plan", at: Date.now(), failed: "offline", id: "send-1", ...more })
const withRoster = (roster: Roster, more: Start = {}): Start => ({ state: fold([], roster, 0), roster, makeDm: async () => "d2", ...more })

async function retryOf(row: Pending, next: Start): Promise<unknown> {
  await open("the open channel", next)
  await act(async () => void changeUnsent(me, () => [row]))
  return retry()
}

describe("a line stays with the one it was written for", () => {
  const taken: [string, Roster][] = [
    ["an agent", [jow, left, botAna]],
    ["another person", [jow, left, newAna]],
  ]
  for (const [whom, roster] of taken) {
    test(`it doesn't go out when the name now belongs to ${whom}`, async () => {
      await open("the open channel", { makeDm: () => Promise.reject(new Error("offline")) })
      await post(toAna)
      expect(unsentIn(me)).toMatchObject([{ aim: { pk: "pk-ana", person: true }, waits: "soon" }])
      await open("the open channel", withRoster(roster))
      expect(await retry()).toBeInstanceOf(Error)
      expect(sent).toEqual([])
      expect(unsentIn(me)).toMatchObject([{ text: "the plan", waits: "other", failed: "the name ana now belongs to someone else" }])
    })

    test(`its own room doesn't let it out either when the name now belongs to ${whom}`, async () => {
      const state = { ...fold([], roster, 0), rooms: roomed.rooms } as unknown as ChannelState
      const aim = { pk: "pk-ana", person: true }
      for (const row of [line({ aim, dmRoom: "d1" }), line({ aim })]) {
        expect(await retryOf(row, withRoster(roster, { state }))).toBeInstanceOf(Error)
        expect(sent).toEqual([])
        expect(unsentIn(me)).toMatchObject([{ text: "the plan", waits: "other" }])
      }
    })

    test(`a new message goes to ${whom}, not into the room of who left`, async () => {
      const state = { ...fold([], roster, 0), rooms: roomed.rooms } as unknown as ChannelState
      await open("the open channel", withRoster(roster, { state }))
      expect(await post(toAna)).toBe(9)
      expect(ways()).toEqual([whom === "an agent" ? [undefined, ["ana"], true] : ["d2", undefined, undefined]])
    })

    test(`an older line with only the name stays, when it could also mean ${whom}`, async () => {
      expect(await retryOf(line(), withRoster(roster))).toBeInstanceOf(Error)
      expect(sent).toEqual([])
      expect(unsentIn(me)).toMatchObject([{ text: "the plan", waits: "unclear" }])
    })
  }

  test("one for an agent doesn't go to a person who has the name now", async () => {
    expect(await retryOf(line({ aim: { pk: "pk-old-bot", person: false } }), withRoster([jow, { ...botAna, pk: "pk-old-bot", active: false }, ana]))).toBeInstanceOf(Error)
    expect(sent).toEqual([])
    expect(unsentIn(me)).toMatchObject([{ waits: "other" }])
  })

  test("an older line goes when only one member ever had the name", async () => {
    expect(await retryOf(line(), withRoster(everyone))).toBe(9)
    expect(await retryOf(line({ where: { kind: "dm", with: "bot" } }), withRoster(everyone))).toBe(9)
    expect(ways()).toEqual([
      ["d2", undefined, undefined],
      [undefined, ["bot"], true],
    ])
  })

  test("an owner whose seat counts as an agent is a person", async () => {
    const boss = { ...ana, kind: "agent", owner: true } as Roster[number]
    await open("the open channel", withRoster([{ ...jow, owner: false }, boss]))
    expect(await post(toAna)).toBe(9)
    expect(ways()).toEqual([["d2", undefined, undefined]])
  })

  test("it still goes into its own room after they have left", async () => {
    expect(await retryOf(line({ aim: { pk: "pk-ana", person: true }, dmRoom: "d1" }), withRoster([jow, left]))).toBe(9)
    expect(ways()).toEqual([["d1", undefined, undefined]])
  })
})

test("a new room is saved with the line before it goes out, and a restart brings it back", async () => {
  const rows = new Map<string, unknown>()
  const gate = Promise.withResolvers<void>()
  let isSlow = false
  const shelf: RecordShelf = {
    all: async () => [...rows],
    put: async (owner, row) => {
      if (isSlow) await gate.promise
      rows.set(`${owner}\n${row.id}`, structuredClone(row))
    },
    drop: async (owner, id) => void rows.delete(`${owner}\n${id}`),
    tidy: async () => {},
    clear: async () => {},
  }
  await restoreUnsent(shelf)
  const makeDm = async () => {
    isSlow = true
    return "d2"
  }
  await open("the open channel", { makeDm, send: () => Promise.reject(new Error("offline")) })
  let going: Promise<unknown> | undefined
  await act(async () => {
    going = openedRun("kiwi")
      ?.post(toAna, "the plan", {})
      .catch((err: unknown) => err)
    await new Promise((done) => setTimeout(done, 30))
  })
  expect(unsentIn(me)).toMatchObject([{ dmRoom: "d2" }])
  expect(sent).toEqual([])
  await act(async () => {
    gate.resolve()
    await going
    await new Promise((done) => setTimeout(done, 5))
  })
  expect(ways()).toEqual([["d2", undefined, undefined]])
  await act(async () => root?.unmount())
  root = null
  await restoreUnsent(shelf)
  expect(unsentIn(me)).toMatchObject([{ text: "the plan", dmRoom: "d2", aim: { pk: "pk-ana", person: true } }])
})

describe("the line says why it waits", () => {
  const html = (waits: DmWaits, people: { name: string; kind: string }[], connection = "live", former: typeof people = []) =>
    renderToStaticMarkup(
      <ActContext value={{ actions: {} } as unknown as Act}>
        <Unsent
          channel={{ code: "kiwi", connection, people, former } as unknown as Channel}
          m={{ seq: -1, from: "jow", at: 0, text: wrote("the plan"), where: toAna, failed: "this is why", waits } as Message}
        />
      </ActContext>
    )
  for (const waits of DM_WAITS) test(`beside the line: ${waits}`, () => expect(html(waits, [])).toContain("Couldn&#x27;t send: this is why"))

  test("Retry is there only where it can help", () => {
    const here = [{ name: "ana", kind: "human" }]
    expect(DM_WAITS.filter((waits) => html(waits, [], "live", here).includes("Retry"))).toEqual(["soon", "old"])
    expect(DM_WAITS.filter((waits) => html(waits, here).includes("Retry"))).toEqual(["soon", "left", "old"])
  })

  test("without a connection a room that isn't there yet is not the reason", () => expect(html("soon", [], "reconnecting")).toContain("no connection"))
})

test("a line that waited without a room never goes out open at Retry", async () => {
  await open("the open channel", { makeDm: () => Promise.reject(new Error("offline")) })
  changeUnsent(me, () => [{ key: 1, where: toAna, text: "the plan", at: Date.now(), failed: "offline", id: "send-1" }])
  expect(await retry()).toBeInstanceOf(Error)
  expect(sent).toEqual([])
  expect(unsentIn(me)).toMatchObject([{ id: "send-1", where: toAna, failed: expect.any(String) }])
})

test("a restart keeps the room of a line that waits, and who it is for", () => {
  const row = line({ dmRoom: "d1", aim: { pk: "pk-ana", person: true }, waits: "soon" })
  expect(rowIn(JSON.parse(JSON.stringify(row)))).toEqual(row)
  expect(rowIn({ ...row, dmRoom: 7 })).toBeNull()
  expect(rowIn({ ...row, aim: { pk: "pk-ana" } })).toBeNull()
  expect(rowIn({ ...row, waits: "later" })).toBeNull()
})

test("a line that waited for an update in 2026.12.14-rc.3 is read as one that waits for its room", () => {
  const row = line({ aim: { pk: "pk-ana", person: true }, waits: "soon" })
  expect(rowIn({ ...row, waits: "update" })).toEqual(row)
  expect(rowIn({ ...row, waits: "update", images: null })).toEqual({ ...row, images: [], lostImages: true })
})

test("a line that waited for an update in 2026.12.14-rc.3 says what it waits for now, and Retry sends it into the room that is made", async () => {
  const was = line({ aim: { pk: "pk-ana", person: true }, at: Date.now() - 2 * 3_600_000, failed: "your app has to be updated before it can write to ana", waits: "soon" })
  const rows = new Map<string, unknown>([[keyOf(me, "send-1"), { ...was, id: "send-1", waits: "update" }]])
  const shelf: RecordShelf = {
    all: async () => [...rows],
    put: async (owner, row) => void rows.set(keyOf(owner, row.id), row),
    drop: async (owner, id) => void rows.delete(keyOf(owner, id)),
    tidy: async () => {},
    clear: async () => {},
  }
  await restoreUnsent(shelf)
  await open("the open channel", { makeDm: async () => "d2" })
  expect(unsentIn(me)).toMatchObject([{ id: "send-1", waits: "soon", failed: "the room for direct messages with ana isn't there yet" }])
  expect(sent).toEqual([])
  expect(await retry()).toBe(9)
  expect(ways()).toEqual([["d2", undefined, undefined]])
  expect(rows.size).toBe(0)
})

describe("an answer in a room for two stays in that room", () => {
  const said = (seq: number, from: string, body: string, more: Partial<Wire> = {}): Wire =>
    ({ v: 1, id: `m${seq}`, seq, ts: seq, rts: seq, from, pk: `pk-${from}`, sigOk: true, kind: "msg", body, ...more }) as Wire
  const before = [said(1, "ana", "can **you** come?", { to: ["jow"], dm: true }), said(2, "bot", "lunch?")]
  const made = said(3, "jow", "", { kind: "event", ev: { op: "room.create", id: "d1", name: "", members: own.members, dm: true } })
  const ops = said(4, "jow", "", { kind: "event", ev: { op: "room.create", id: "ops1", name: "ops", members: own.members } })
  const log = [...before, made, ops, said(5, "ana", "only for you", { room: "d1" })]
  const at = (messages: Wire[], more: Start = {}): Start => ({ messages, state: fold(messages, everyone, 0), ...more })
  const landed = (messages: Wire[]) => {
    const next = said(messages.length + 1, "jow", bodies.at(-1) ?? "", { ...(sent.at(-1) as Partial<Wire>), id: "next" })
    const state = fold([...messages, next], everyone, 0)
    return [state.roomOf.get(next.seq), state.placeOf.get(next.seq)?.kind, messageSentTo(state, next, "bot")]
  }
  const QUOTED = "> `can you come?`\n\nthe plan"
  const inside = (messages: Wire[], room = "d1") => {
    expect(bodies).toEqual([QUOTED])
    expect(sent).toMatchObject([{ kind: "msg", room }])
    expect(sent[0]).not.toHaveProperty("re")
    expect(landed(messages)).toEqual([room, "main", false])
  }

  for (const how of ["the open channel", "a channel you just left"] as const) {
    test(`an older line it answers is quoted above it, from ${how}`, async () => {
      await open(how, at(log))
      expect(await post(toAna, { replyTo: 1 })).toBe(9)
      inside(log)
    })

    test(`a line of the room keeps its link, from ${how}`, async () => {
      await open(how, at(log))
      expect(await post(toAna, { replyTo: 5 })).toBe(9)
      expect(bodies).toEqual(["the plan"])
      expect(sent).toMatchObject([{ room: "d1", re: [5] }])
      expect(landed(log)).toEqual(["d1", "main", false])
    })
  }

  test("after a failure, at Retry", async () => {
    await open("the open channel", at(log, { send: () => Promise.reject(new Error("offline")) }))
    await post(toAna, { replyTo: 1 })
    expect(unsentIn(me)).toMatchObject([{ text: "the plan", replyTo: 1, dmRoom: "d1" }])
    ;[sent, bodies] = [[], []]
    await open("the open channel", at(log))
    expect(await retry()).toBe(9)
    inside(log)
  })

  test("a line kept over a restart", async () => {
    const kept = rowIn(JSON.parse(JSON.stringify(line({ replyTo: 1, dmRoom: "d1", aim: { pk: "pk-ana", person: true } }))))
    if (!kept) throw new Error("the line wasn't kept")
    expect(await retryOf(kept, at(log))).toBe(9)
    inside(log)
  })

  test("a line from before the room, also when the room is made for it", async () => {
    expect(await retryOf(line({ replyTo: 1 }), at(log))).toBe(9)
    inside(log)
    ;[sent, bodies] = [[], []]
    expect(await retryOf(line({ replyTo: 1 }), at(before, { makeDm: async () => "d1" }))).toBe(9)
    inside([...before, made])
  })

  test("a line sent again from its box", async () => {
    await open("the open channel", at(log))
    expect(await post(toAna, { replyTo: 1, id: "send-again", box: { key: "kiwi dm:ana" } })).toBe(9)
    inside(log)
  })

  test("a line sent again after Back to draft", async () => {
    const box = composerKey("kiwi", toAna)
    const taken: string[] = []
    const off = onTakeOut((id) => void taken.push(id), "kiwi")
    const block = { th: "dm:ana", id: "b1" }
    await open("the open channel", at(log, { send: () => Promise.reject(new Error("offline")) }))
    await post(toAna, { replyTo: 1, block })
    const kept = unsentIn(me)[0]
    if (!kept) throw new Error("the line wasn't kept")
    ;[sent, bodies] = [[], []]
    let going: Promise<void> | undefined
    const actions = { discard: (_code: string, seq: number) => void (going = openedRun("kiwi")?.discard(-seq)) }
    const pressed = createRoot(container() as unknown as HTMLElement)
    const failed = { seq: -kept.key, from: "jow", at: 0, text: wrote(kept.text), where: toAna, failed: "offline", block: "b1" } as Message
    const line = Unsent
    let press: (() => void) | undefined
    const Spy = () => {
      const shown = line({ channel: { code: "kiwi", connection: "live", people: [], former: [] } as unknown as Channel, m: failed })
      if (!shown) throw new Error("the failed line has no buttons")
      const { children } = shown.props as { children: { props?: { onClick?: () => void } }[] }
      press = children.at(-1)?.props?.onClick
      return null
    }
    await act(async () =>
      pressed.render(
        <ActContext value={{ actions } as unknown as Act}>
          <Spy />
        </ActContext>
      )
    )
    await act(async () => {
      press?.()
      await going
    })
    await act(async () => pressed.unmount())
    off()
    expect([taken, drafts.get(box), replyBack(box)]).toEqual([["b1"], "the plan", 1])
    expect(unsentIn(me)).toEqual([])
    const back = takeReturned(box)
    await open("the open channel", at(log))
    expect(await post(toAna, { replyTo: back?.replyTo, id: back?.id, box: { key: box } })).toBe(9)
    inside(log)
  })

  test("deleted words are not quoted", async () => {
    const gone = [...log, said(6, "ana", "", { kind: "event", ev: { op: "msg.delete", seq: 1 } })]
    await open("the open channel", at(gone))
    expect(await post(toAna, { replyTo: 1 })).toBe(9)
    expect(bodies).toEqual(["the plan"])
    expect(landed(gone)).toEqual(["d1", "main", false])
  })

  test("in a members-only room with a name, an answer to a line from elsewhere isn't sent", async () => {
    await open("the open channel", at(log))
    expect(await post({ kind: "room", room: "ops1" }, { replyTo: 2 })).toBeInstanceOf(Error)
    expect(sent).toEqual([])
  })
})
