import { expect, test } from "bun:test"

import { forgetChannelStashes, stashText } from "~/chat/stash"
import { composerKey, forgetChannelDrafts, keptAttached, keptDrafts, type FileShelf } from "~/chat/drafts"
import type { Upload, Where } from "~/model"

const image: Upload = { name: "a.png", mime: "image/png", data: "AAAA" }
const general: Where = { kind: "room", room: "general" }

test("leaving or closing a channel takes its unsent drafts and images off the disk, and only its own", async () => {
  const box = new Map<string, string>()
  const on = { getItem: (k: string) => box.get(k) ?? null, setItem: (k: string, v: string) => void box.set(k, v), removeItem: (k: string) => void box.delete(k) }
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

  await forgetChannelDrafts("ab12", kept, files)

  expect([...kept.keys()]).toEqual([other])
  expect([...keptDrafts(on).keys()]).toEqual([other])
  expect([...rows.keys()]).toEqual([other])
})

test("words lent to a held answer are forgotten with their channel, also when the answer ends later", async () => {
  const box = new Map<string, string>()
  const on = { getItem: (k: string) => box.get(k) ?? null, setItem: (k: string, v: string) => void box.set(k, v), removeItem: (k: string) => void box.delete(k) }
  const gone = composerKey("ab12", general)
  const other = composerKey("ab123", general)
  const kept = keptDrafts(on, 0)
  kept.set(gone, "typed for an answer")
  kept.set(other, "another answer")
  const loan = kept.lend(gone)
  const stays = kept.lend(other)

  await forgetChannelDrafts("ab12", kept, keptAttached(null))

  expect([...keptDrafts(on)]).toEqual([[other, "another answer"]])
  expect(loan.back()).toBe(false)
  kept.set(other, "newer words")
  kept.flush()
  expect([...keptDrafts(on)]).toEqual([[other, "another answer\n\nnewer words"]])
  expect(stays.back()).toBe(true)
})

test("its stashed drafts go too, and another channel's stay", () => {
  const box = new Map<string, string>()
  const was = Object.getOwnPropertyDescriptor(globalThis, "localStorage")
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: (k: string) => box.get(k) ?? null, setItem: (k: string, v: string) => void box.set(k, v) } })
  const gone = composerKey("cd34", general)
  const other = composerKey("cd345", general)
  stashText(gone, "parked words")
  stashText(other, "still parked")
  forgetChannelStashes("cd34")
  expect(JSON.parse(box.get("kiwi:stash") ?? "{}")).toEqual({ [other]: [expect.objectContaining({ text: "still parked" })] })
  if (was) Object.defineProperty(globalThis, "localStorage", was)
  else delete (globalThis as { localStorage?: unknown }).localStorage
})
