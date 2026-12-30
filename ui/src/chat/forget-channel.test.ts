import { expect, test } from "bun:test"

import { boxesOf } from "~/chat/box-key"
import { forgetStashes, stashText } from "~/chat/stash"
import { composerKey, forgetDrafts, keptAttached, keptDrafts, type FileShelf } from "~/chat/drafts"
import type { Upload, Where } from "~/model"

const image: Upload = { name: "a.png", mime: "image/png", data: "AAAA" }
const general: Where = { kind: "room", room: "general" }

const shelf = (box: Map<string, string>) => ({
  getItem: (k: string) => box.get(k) ?? null,
  setItem: (k: string, v: string) => void box.set(k, v),
  removeItem: (k: string) => void box.delete(k),
  key: (i: number) => [...box.keys()][i] ?? null,
  get length() {
    return box.size
  },
})

test("leaving or closing a channel takes its unsent drafts and images off the disk, and only its own", async () => {
  const box = new Map<string, string>()
  const on = shelf(box)
  const rows = new Map<string, unknown>()
  const disk: FileShelf = { all: async () => [...rows], put: async (k, v) => void rows.set(k, v), drop: async (k) => void rows.delete(k) }
  const gone = composerKey("ab12", general)
  const thread = composerKey("ab12", general, 7)
  const other = composerKey("ab123", general)
  const kept = keptDrafts(on, 0)
  kept.set(gone, "half a thought")
  kept.set(thread, "a reply")
  kept.set(other, "stays")
  kept.flush()
  const files = keptAttached(disk)
  files.set(gone, [image])
  files.set(other, [image])
  await files.settled()

  await forgetDrafts(boxesOf("ab12", "pk"), kept, files)

  expect([...kept.keys()]).toEqual([other])
  expect([...keptDrafts(on).keys()]).toEqual([other])
  expect([...rows.keys()]).toEqual([other])
})

test("words lent to a held answer are forgotten with their channel, also when the answer ends later", async () => {
  const box = new Map<string, string>()
  const on = shelf(box)
  const gone = composerKey("ab12", general)
  const other = composerKey("ab123", general)
  const kept = keptDrafts(on, 0)
  kept.set(gone, "typed for an answer")
  kept.set(other, "another answer")
  const loan = kept.lend(gone)
  const stays = kept.lend(other)

  await forgetDrafts(boxesOf("ab12", "pk"), kept, keptAttached(null))

  expect([...keptDrafts(on)]).toEqual([[other, "another answer"]])
  expect(loan.back()).toBe(false)
  kept.set(other, "newer words")
  kept.flush()
  expect([...keptDrafts(on)]).toEqual([[other, "another answer\n\nnewer words"]])
  expect(stays.back()).toBe(true)
})

test("its stashed drafts go too, also those another window put there, and another channel's or person's stay", () => {
  const box = new Map<string, string>()
  const was = Object.getOwnPropertyDescriptor(globalThis, "localStorage")
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: shelf(box) })
  const gone = composerKey("cd34", general)
  const other = composerKey("cd345", general)
  stashText(gone, "parked words")
  stashText(other, "still parked")
  box.set(`kiwi:stash:cd34:pk:{"kind":"room"}:\nx`, JSON.stringify({ text: "from another window", at: 1 }))
  box.set(`kiwi:stash:cd34:someone:{"kind":"room"}:\ny`, JSON.stringify({ text: "of somebody else", at: 1 }))
  forgetStashes(boxesOf("cd34", "pk"))
  expect([...box.values()].map((line) => (JSON.parse(line) as { text: string }).text)).toEqual(["still parked", "of somebody else"])
  if (was) Object.defineProperty(globalThis, "localStorage", was)
  else delete (globalThis as { localStorage?: unknown }).localStorage
})
