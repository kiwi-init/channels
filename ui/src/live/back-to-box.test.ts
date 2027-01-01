import { afterAll, afterEach, beforeAll, beforeEach, expect, mock, test } from "bun:test"
import { act, createElement, useSyncExternalStore } from "react"
import { createRoot } from "react-dom/client"

import type { StoredMember } from "@kiwi/channel/store.ts"
import { Rejected } from "@kiwi/core/refusals.ts"
import { linePosted, OWN_LINES_KEY } from "~/chat/doc/own-lines"
import { composerKey, drafts, forgetDrafts } from "~/chat/drafts"
import { t } from "~/i18n/i18n"
import { discardLine, useBackToBox } from "~/live/back-to-box"
import type { BackFrom } from "~/live/line-back"
import type { Pending } from "~/live/map"
import { overRelay } from "~/live/over-relay"
import { changeUnsent, restoreUnsent, rowOf, unsentIn, watchUnsent } from "~/live/unsent"
import { ownerOf, type RecordShelf } from "~/live/unsent-shelf"
import type { Where } from "~/model"

const general: Where = { kind: "room", room: "general" }
const member = { code: "kiwi", identity: { name: "jow", pk: "pk-jow" }, access: { roomId: "room" }, at: 0 } as unknown as StoredMember
const me = ownerOf("room", "pk-jow")
const box = composerKey("kiwi", general)
const from: BackFrom = { files: { image: async () => null, fileData: async () => null }, state: { members: new Map() } }

const loading = Promise.withResolvers<never>()
let isAsked = false
void mock.module("~/live/line-back", () => {
  isAsked = true
  return loading.promise
})

function refusedAgain(): Promise<number> {
  const row = rowOf(general, "ship it", "id1", 1, { block: { th: "th1", id: "b1" } })
  changeUnsent(me, (list) => [...list, row])
  return overRelay(member, row, {
    held: false,
    byItself: false,
    from,
    line: { back: "box" },
    send: () => Promise.reject(new Rejected("too long")),
    refused: (words) => words,
    failed() {},
  })
}

const notes = new Map<string, string>()
const storage = {
  get length() {
    return notes.size
  },
  key: (i: number) => [...notes.keys()][i] ?? null,
  getItem: (k: string) => notes.get(k) ?? null,
  setItem: (k: string, v: string) => void notes.set(k, v),
  removeItem: (k: string) => void notes.delete(k),
}

const rows = new Map<string, unknown>()
const disk: { free: Promise<void> } = { free: Promise.resolve() }
const shelf: RecordShelf = {
  all: async () => [...rows],
  put: async (owner, row) => {
    await disk.free
    rows.set(`${owner}\n${row.id}`, structuredClone(row))
  },
  drop: async (owner, id) => void rows.delete(`${owner}\n${id}`),
  tidy: async () => {},
  clear: async () => rows.clear(),
}

async function restarted() {
  await restoreUnsent(shelf, storage)
  return unsentIn(me)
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

const saved = { window: Reflect.get(globalThis, "window"), act: Reflect.get(globalThis, "IS_REACT_ACT_ENVIRONMENT") }

beforeAll(() => {
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage })
  Reflect.set(globalThis, "window", globalThis)
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true)
})
afterAll(() => {
  Reflect.deleteProperty(globalThis, "localStorage")
  Reflect.set(globalThis, "window", saved.window)
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", saved.act)
})

beforeEach(async () => {
  rows.clear()
  notes.clear()
  disk.free = Promise.resolve()
  await restoreUnsent(shelf, storage)
})

afterEach(async () => {
  await forgetDrafts()
  changeUnsent(me, () => [])
})

const byId = (list: readonly Pending[]) => list.toSorted((a, b) => (a.id ?? "").localeCompare(b.id ?? ""))
const offline: Pending = { ...rowOf(general, "and the notes", "id2", 2, { block: { th: "th1", id: "b2" } }), failed: "offline" }

test("the part that moves a line loads only once the disk says that it goes out by hand; when the disk refuses, the line stays", async () => {
  changeUnsent(me, () => [offline])
  await Bun.sleep(5)
  const full = Promise.withResolvers<void>()
  disk.free = full.promise
  const refused = discardLine(member, 2, from).catch(String)
  await Bun.sleep(20)
  expect(isAsked).toBe(false)
  full.reject(new Error("the disk is full"))
  expect(await refused).toBe(`Error: ${t("live.unsent.not.removed")}`)
  expect([isAsked, unsentIn(me).map((p) => p.id)]).toEqual([false, ["id2"]])
})

test("a line that is sent keeps its message's number for after a restart", async () => {
  linePosted("b9", "ship it")
  const row = rowOf(general, "ship it", "id9", 9, { block: { th: "th1", id: "b9" } })
  changeUnsent(me, () => [row])
  await overRelay(member, row, { held: false, byItself: false, from, line: { back: "gone" }, send: () => Promise.resolve(41), refused: (words) => words, failed() {} })
  await Bun.sleep(5)
  expect(JSON.parse(notes.get(OWN_LINES_KEY) ?? "[]")).toEqual([{ block: "b9", seq: 41, corrected: null }])
})

test("a message refused on its way waits for the disk in the same way, and stays a red line when the disk refuses", async () => {
  const row = rowOf(general, "ship it", "id5", 5, {})
  changeUnsent(me, () => [row])
  await Bun.sleep(5)
  const full = Promise.withResolvers<void>()
  const sent = overRelay(member, row, {
    held: false,
    byItself: false,
    from,
    line: { back: "gone" },
    send: () => {
      disk.free = full.promise
      return Promise.reject(new Rejected("too long"))
    },
    refused: (words) => words,
    failed() {},
  }).catch(String)
  await Bun.sleep(20)
  expect(isAsked).toBe(false)
  full.reject(new Error("the disk is full"))
  expect(await sent).toBe("Error: too long")
  expect([isAsked, unsentIn(me)]).toMatchObject([false, [{ id: "id5", text: "ship it", failed: "too long", byHand: true }]])
})

test("a line that turns red loads the part early, but only once the disk has the line as it is now", async () => {
  function Page() {
    useBackToBox(
      me,
      useSyncExternalStore(watchUnsent, () => unsentIn(me))
    )
    return null
  }
  const turnsRed = (id: string) =>
    act(async () => {
      changeUnsent(me, (list) => list.map((p) => (p.id === id ? { ...p, failed: "too long", byHand: true } : p)))
      await Bun.sleep(20)
    })
  changeUnsent(me, () => ["id3", "id4"].map((id, i) => rowOf(general, "ship it", id, i + 3, {})))
  await Bun.sleep(5)
  const root = createRoot(container() as unknown as HTMLElement)
  await act(async () => root.render(createElement(Page)))

  const full = Promise.withResolvers<void>()
  disk.free = full.promise
  await turnsRed("id3")
  expect(isAsked).toBe(false)
  full.reject(new Error("the disk is full"))
  await Bun.sleep(20)
  expect(isAsked).toBe(false)

  const slow = Promise.withResolvers<void>()
  disk.free = slow.promise
  await act(async () => void changeUnsent(me, (list) => list.map((p) => ({ ...p }))))
  await turnsRed("id4")
  expect(isAsked).toBe(false)
  slow.resolve()
  await Bun.sleep(20)
  expect([isAsked, [...rows.values()]]).toMatchObject([true, [{ byHand: true }, { byHand: true }]])
  await act(async () => root.unmount())
})

test("while the part that moves a line loads, and when it doesn't load, the line stays on the disk and goes out only by hand", async () => {
  const slow = Promise.withResolvers<void>()
  changeUnsent(me, () => [offline])
  await Bun.sleep(5)
  const sent = refusedAgain().catch(String)
  await Bun.sleep(5)
  disk.free = slow.promise
  const pressed = discardLine(member, 2, from).catch(String)
  await Bun.sleep(5)
  slow.resolve()
  await Bun.sleep(20)
  const stay = [
    { id: "id1", text: "ship it", failed: "too long", byHand: true },
    { id: "id2", text: "and the notes", failed: "offline", byHand: true },
  ]
  const closed = byId(await restarted())
  expect(closed).toMatchObject(stay)
  expect(closed.map((p) => p.resend)).toEqual([undefined, undefined])

  loading.reject(new Error("Failed to fetch dynamically imported module"))
  expect([await sent, await pressed]).toEqual(["Rejected: too long", `Error: ${t("live.unsent.not.removed")}`])
  expect(byId(unsentIn(me))).toMatchObject(stay)
  expect(byId(await restarted())).toMatchObject(stay)
  expect(drafts.get(box) ?? "").toBe("")
})
