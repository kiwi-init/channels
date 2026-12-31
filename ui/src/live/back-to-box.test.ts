import { afterAll, afterEach, beforeAll, beforeEach, expect, mock, test } from "bun:test"

import type { StoredMember } from "@kiwi/channel/store.ts"
import { Rejected } from "@kiwi/core/refusals.ts"
import { composerKey, drafts, forgetDrafts } from "~/chat/drafts"
import { t } from "~/i18n/i18n"
import { discardLine } from "~/live/back-to-box"
import type { BackFrom } from "~/live/line-back"
import type { Pending } from "~/live/map"
import { overRelay } from "~/live/over-relay"
import { changeUnsent, restoreUnsent, rowOf, unsentIn } from "~/live/unsent"
import { ownerOf, type RecordShelf } from "~/live/unsent-shelf"
import type { Where } from "~/model"

const general: Where = { kind: "room", room: "general" }
const member = { code: "kiwi", identity: { name: "jow", pk: "pk-jow" }, access: { roomId: "room" }, at: 0 } as unknown as StoredMember
const me = ownerOf("room", "pk-jow")
const box = composerKey("kiwi", general)
const from: BackFrom = { files: { image: async () => null, fileData: async () => null }, state: { members: new Map() } }

const loading = Promise.withResolvers<never>()
void mock.module("~/live/line-back", () => loading.promise)

function refusedAgain(): Promise<number> {
  const row = rowOf(general, "ship it", "id1", 1, { block: { th: "th1", id: "b1" } })
  changeUnsent(me, () => [row])
  return overRelay(member, row, {
    held: false,
    byItself: false,
    line: { back: "box", from },
    send: () => Promise.reject(new Rejected("too long")),
    refused: (words) => words,
    failed() {},
  })
}

const disk = new Map<string, string>()
const storage = {
  get length() {
    return disk.size
  },
  key: (i: number) => [...disk.keys()][i] ?? null,
  getItem: (k: string) => disk.get(k) ?? null,
  setItem: (k: string, v: string) => void disk.set(k, v),
  removeItem: (k: string) => void disk.delete(k),
}

const rows = new Map<string, unknown>()
const shelf: RecordShelf = {
  all: async () => [...rows],
  put: async (owner, row) => void rows.set(`${owner}\n${row.id}`, structuredClone(row)),
  drop: async (owner, id) => void rows.delete(`${owner}\n${id}`),
  tidy: async () => {},
  clear: async () => rows.clear(),
}

async function restarted() {
  await restoreUnsent(shelf, storage)
  return unsentIn(me)
}

beforeAll(() => void Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage }))
afterAll(() => void Reflect.deleteProperty(globalThis, "localStorage"))

beforeEach(() => restoreUnsent(shelf, storage))

afterEach(async () => {
  await forgetDrafts()
  changeUnsent(me, () => [])
})

test("while the part that moves a line loads, and when it doesn't load, the line stays on the disk and goes out only by hand", async () => {
  const sent = refusedAgain().catch(String)
  const offline = { ...rowOf(general, "and the notes", "id2", 2, { block: { th: "th1", id: "b2" } }), failed: "offline" }
  changeUnsent(me, (list) => [...list, offline])
  const pressed = discardLine(member, 2, from).catch(String)
  await Bun.sleep(20)
  const stay = [
    { id: "id1", text: "ship it", failed: "too long", byHand: true },
    { id: "id2", text: "and the notes", failed: "offline", byHand: true },
  ]
  const byId = (list: readonly Pending[]) => list.toSorted((a, b) => (a.id ?? "").localeCompare(b.id ?? ""))
  const closed = byId(await restarted())
  expect(closed).toMatchObject(stay)
  expect(closed.map((p) => p.resend)).toEqual([undefined, undefined])

  loading.reject(new Error("Failed to fetch dynamically imported module"))
  expect([await sent, await pressed]).toEqual(["Rejected: too long", `Error: ${t("live.unsent.not.removed")}`])
  expect(byId(unsentIn(me))).toMatchObject(stay)
  expect(byId(await restarted())).toMatchObject(stay)
  expect(drafts.get(box) ?? "").toBe("")
})
