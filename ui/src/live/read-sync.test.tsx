import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"

import { forgetSeen, markSeenIn, seenIn } from "@kiwi/app/threads.ts"
import type { ChannelLink } from "@kiwi/channel/channel-ops.ts"
import { readerOf } from "@kiwi/channel/reader.ts"
import { useMarksSync } from "~/live/read-sync"

type Marks = Record<string, number>

const container = () => ({
  nodeType: 1,
  tagName: "DIV",
  nodeName: "DIV",
  namespaceURI: "http://www.w3.org/1999/xhtml",
  addEventListener() {},
  removeEventListener() {},
  ownerDocument: { addEventListener() {}, removeEventListener() {}, defaultView: { HTMLIFrameElement: class {}, document: { activeElement: null } } },
})

const disk = new Map<string, string>()
const storage = { getItem: (k: string) => disk.get(k) ?? null, setItem: (k: string, v: string) => void disk.set(k, v), removeItem: (k: string) => void disk.delete(k) }
const windowEvents = new EventTarget()
const GLOBALS = ["window", "document", "localStorage", "IS_REACT_ACT_ENVIRONMENT"] as const
const saved = GLOBALS.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
const set = (name: (typeof GLOBALS)[number], value: unknown) => Object.defineProperty(globalThis, name, { configurable: true, writable: true, value })
let root: Root | null = null

beforeAll(() => {
  set("localStorage", storage)
  set("window", {
    addEventListener: windowEvents.addEventListener.bind(windowEvents),
    removeEventListener: windowEvents.removeEventListener.bind(windowEvents),
    setInterval: () => 0,
    clearInterval() {},
  })
  set("document", { visibilityState: "visible", addEventListener() {}, removeEventListener() {} })
  set("IS_REACT_ACT_ENVIRONMENT", true)
})

afterAll(() => {
  for (const [name, was] of saved) {
    if (was) Object.defineProperty(globalThis, name, was)
    else Reflect.deleteProperty(globalThis, name)
  }
})

const close = async () => {
  await act(async () => root?.unmount())
  root = null
}

afterEach(close)

let count = 0
const nextReader = () => readerOf(`read-sync-${count++}`, "pk-jow")
let reader = nextReader()
beforeEach(() => {
  disk.clear()
  reader = nextReader()
})

function noteOf() {
  const note: Marks = {}
  const wrote: Marks[] = []
  const relay = { isUp: true }
  const syncMarks = async (local: Marks, { write = true, as }: { write?: boolean; as?: string } = {}) => {
    if (as !== "pk-jow") throw new Error(`marks for ${as}`)
    if (!relay.isUp) throw new Error("offline")
    const merged = { ...note }
    for (const [key, at] of Object.entries(local)) merged[key] = Math.max(merged[key] ?? 0, at)
    if (write) {
      wrote.push({ ...local })
      Object.assign(note, merged)
    }
    return merged
  }
  return { note, wrote, relay, ch: { pk: "pk-jow", syncMarks } as unknown as ChannelLink }
}

function Synced({ ch }: { ch: ChannelLink }) {
  useMarksSync(ch, reader, true)
  return null
}

const open = async (ch: ChannelLink) => {
  root = createRoot(container() as unknown as HTMLElement)
  await act(async () => root?.render(<Synced ch={ch} />))
}

const leaveWindow = () => act(async () => void windowEvents.dispatchEvent(new Event("blur")))

const restart = async (ch: ChannelLink) => {
  await close()
  const kept = { marks: { ...seenIn(reader) }, sent: disk.get(`mc.places-sent.${reader}`) }
  forgetSeen(reader)
  markSeenIn(reader, kept.marks)
  if (kept.sent !== undefined) disk.set(`mc.places-sent.${reader}`, kept.sent)
  await open(ch)
}

test("what was read while offline is sent after a restart, once (#3800)", async () => {
  const { note, wrote, relay, ch } = noteOf()
  await open(ch)
  markSeenIn(reader, { main: 4 })
  await leaveWindow()
  expect(note).toEqual({ main: 4 })
  relay.isUp = false
  markSeenIn(reader, { main: 9 })
  await leaveWindow()
  expect(note).toEqual({ main: 4 })
  await restart(ch)
  relay.isUp = true
  await leaveWindow()
  await leaveWindow()
  expect(wrote).toEqual([{ main: 4 }, { main: 9 }])
})

test("what was sent before is not sent again after a restart, and an empty record never is", async () => {
  const { wrote, ch } = noteOf()
  await open(ch)
  await leaveWindow()
  expect(wrote).toEqual([])
  markSeenIn(reader, { main: 4 })
  await leaveWindow()
  await restart(ch)
  await leaveWindow()
  expect(wrote).toEqual([{ main: 4 }])
})

test("leaving a channel forgets what was sent there", async () => {
  const { ch } = noteOf()
  await open(ch)
  markSeenIn(reader, { main: 4 })
  await leaveWindow()
  expect([...disk.keys()]).toEqual([`mc.places-sent.${reader}`])
  await close()
  forgetSeen(reader)
  expect([...disk.keys()]).toEqual([])
})
