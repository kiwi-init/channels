import "~/i18n/en/v2"

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, spyOn, test } from "bun:test"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"

import * as members from "@kiwi/channel/store.ts"
import * as channels from "@kiwi/channel/use-channel.ts"
import { fold, type Roster } from "@kiwi/core/state.ts"
import type { Message as Wire } from "@kiwi/core/protocol.ts"
import * as secretStore from "@kiwi/secrets/secrets.ts"
import { OpenMember } from "~/live/channel"
import { HomeMembers } from "~/live/home"
import { useHome, useOpened } from "~/live/store"
import type { ChannelTile } from "~/model"
import { projectCards, sideLabel } from "~/v2/parts"

const NOW = 1_800_000_000_000
const JOINED = NOW - 10_000
const LEFT = 50_000

const roster: Roster = [
  { name: "jow", pk: "pk-jow", owner: true, at: 0, active: true, kind: "human", display: "Jow" },
  { name: "win", pk: "pk-win", owner: false, at: JOINED, active: true, kind: "agent", role: "lead", runs: { harness: "claude" } },
]
const asked = { v: 1, id: "w5", seq: 5, from: "jow", to: ["win"], pk: "pk-jow", sigOk: true, kind: "msg", body: "any news?", ts: NOW - 5_000, rts: NOW - 5_000 } as Wire
const member: members.StoredMember = { code: "kiwi", identity: { name: "jow", pk: "pk-jow" }, access: { roomId: "room" }, at: 0 } as unknown as members.StoredMember
const tile: ChannelTile = { code: "kiwi", title: "kiwi", state: "member", unread: 0, needsYou: 0, last: 0 }

function handleOf(asleep: readonly string[]): channels.ChannelHandle {
  const none = async () => {}
  return {
    ch: { syncMarks: () => new Promise(() => {}) },
    connection: "live",
    gone: null,
    messages: [asked],
    reach: [],
    unbrokenFrom: 1,
    roster,
    rosterIn: true,
    state: fold([asked], roster, NOW),
    online: new Map(),
    asleep,
    answered: true,
    isOwner: false,
    requests: [],
    send: async () => 0,
    refreshRequests: none,
    refreshRoster: none,
    head: 5,
    marks: new Map(),
    pkOf: (name: string) => `pk-${name}`,
    foldFrom: () => fold([asked], roster, NOW),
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
let root: Root | null = null

const kept = new Map<string, string>()
const storage = {
  get length() {
    return kept.size
  },
  key: (i: number) => [...kept.keys()][i] ?? null,
  getItem: (key: string) => kept.get(key) ?? null,
  setItem: (key: string, value: string) => void kept.set(key, value),
  removeItem: (key: string) => void kept.delete(key),
}

beforeAll(() => {
  Object.defineProperty(globalThis, "localStorage", { configurable: true, writable: true, value: storage })
  Object.defineProperty(globalThis, "window", { configurable: true, writable: true, value: globalThis })
  Object.defineProperty(globalThis, "document", { configurable: true, writable: true, value: { hidden: false, addEventListener() {}, removeEventListener() {} } })
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true })
})

afterAll(() => {
  for (const [name, was] of saved) {
    if (was) Object.defineProperty(globalThis, name, was)
    else Reflect.deleteProperty(globalThis, name)
  }
})

beforeEach(() => {
  kept.clear()
  jest.useFakeTimers({ now: NOW })
  const secrets = { ...secretStore.secrets(), channels: [{ code: "kiwi", access: {} }] } as unknown as ReturnType<typeof secretStore.useSecrets>
  spies.push(spyOn(secretStore, "useSecrets").mockReturnValue(secrets), spyOn(members, "loadMember").mockReturnValue(member))
})

afterEach(async () => {
  await act(async () => root?.unmount())
  root = null
  for (const spy of spies.splice(0)) spy.mockRestore()
  jest.useRealTimers()
})

async function mounted(asleep: readonly string[]) {
  const handle = handleOf(asleep)
  spies.push(spyOn(channels, "useChannel").mockReturnValue(handle))
  let open: ReturnType<typeof useOpened> = null
  let home: ReturnType<typeof useHome> = []
  const Probe = () => {
    open = useOpened()
    home = useHome()
    return null
  }
  root = createRoot(container() as unknown as HTMLElement)
  await act(async () =>
    root?.render(
      <>
        <Probe />
        <OpenMember member={member} view={{ where: null, task: null, thread: null }} />
        <HomeMembers />
      </>
    )
  )
  return {
    receipt: () => open?.channel.messages.find((m) => m.seq === 5)?.sign,
    card: () => projectCards([tile], home, null).map(sideLabel)[0],
    pass: (ms: number) => act(async () => void jest.advanceTimersByTime(ms)),
  }
}

describe("a new agent that never listens, in a channel where nothing else happens", () => {
  test.each([
    ["deaf", ["win"], "win can't be woken", "kiwi, win isn't listening"],
    ["off", [], "win isn't listening", "kiwi, win is offline"],
  ] as const)("the receipt and the home card say %s once it had time to start", async (_, asleep, gone, label) => {
    const view = await mounted(asleep)
    await view.pass(LEFT - 1)
    expect(view.receipt()).toBeUndefined()
    expect(view.card()).toBe("kiwi")
    await view.pass(1)
    expect(view.receipt()).toEqual({ gone })
    expect(view.card()).toBe(label)
  })
})
