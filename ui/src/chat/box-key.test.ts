import { afterAll, expect, test } from "bun:test"

import type { ChannelView, StoreSnapshot } from "@kiwi/secrets/secrets.ts"
import type { Upload, Where } from "~/model"

const CODE = `mc2-${"a".repeat(22)}-${"b".repeat(16)}`
const OTHER = `mc2-${"c".repeat(22)}-${"b".repeat(16)}`
const general: Where = { kind: "room", room: "general" }
const image: Upload = { name: "a.png", mime: "image/png", data: "AAAA" }

const disk = new Map<string, string>()
const localStorage = { getItem: (k: string) => disk.get(k) ?? null, setItem: (k: string, v: string) => void disk.set(k, v), removeItem: (k: string) => void disk.delete(k) }
const as = (pk: string, code = CODE) => ({ code, label: "jow", pk, at: 1, access: { roomId: "room" } }) as unknown as ChannelView
const snapshot = (...channels: ChannelView[]) => ({ relayUrl: "", person: null, channels, aside: [], computers: [], phones: [], pending: [], personalities: [] }) as unknown as StoreSnapshot
let publish: (next: StoreSnapshot) => void = () => {}
const here = (...channels: ChannelView[]) => publish(snapshot(...channels))

const old = `${CODE}:${JSON.stringify(general)}:`
const left = `${OTHER}:${JSON.stringify(general)}:`
disk.set("kiwi:drafts", JSON.stringify({ [old]: "from the older app", [left]: "of a channel left before" }))
disk.set("kiwi:stash", JSON.stringify({ [old]: [{ text: "parked in the older app", at: 1 }] }))

const was = (["window", "localStorage"] as const).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
const kiwi = { getSnapshot: () => snapshot(as("maya")), onStore: (on: typeof publish) => void (publish = on) }
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: localStorage })
Object.defineProperty(globalThis, "window", { configurable: true, value: { kiwi, dispatchEvent: () => true, addEventListener() {}, localStorage } })

const { attached, composerKey, drafts, forgetDrafts, giveBack, keptDrafts, wordsBack } = await import("~/chat/drafts")
const { takeUnkept } = await import("~/chat/box-key")
const { stashText } = await import("~/chat/stash")
const { forgetUnsent } = await import("~/live/unsent")
const { forgetChannel } = await import("@kiwi/channel/store.ts")

const box = () => composerKey(CODE, general)
const seen = () => [drafts.get(box()), attached.get(box())]
const stashed = () => disk.get("kiwi:stash") ?? ""
const leave = () =>
  forgetChannel(CODE).catch(() => {
    // This bridge can't forget a key: only what the page keeps is looked at here.
  })

afterAll(() => {
  for (const [name, had] of was) {
    if (had) Object.defineProperty(globalThis, name, had)
    else Reflect.deleteProperty(globalThis, name)
  }
})

test("what the older app saved is its member's, and a channel left before gives nothing", () => {
  expect(drafts.get(box())).toBe("from the older app")
  expect([...drafts.values()]).toEqual(["from the older app"])
  expect(disk.get("kiwi:drafts")).toBe(JSON.stringify({ [box()]: "from the older app" }))
  expect(JSON.parse(stashed())).toEqual({ [box()]: [{ text: "parked in the older app", at: 1 }] })
  stashText(box(), "newer")
  expect(JSON.parse(stashed())).toEqual({ [box()]: [expect.objectContaining({ text: "newer" }), expect.objectContaining({ text: "parked in the older app" })] })
})

const start = async (pk: string, run = "") => {
  here(as(pk))
  await import(`${import.meta.dir}/stash.ts?${pk}${run}`)
  return keptDrafts(localStorage).get(box())
}

for (const name of ["kiwi:drafts", "kiwi:stash"] as const)
  test(`when the first member's start can't save ${name} again, the next member still finds nothing, and the first one hears it`, async () => {
    const was = [disk.get("kiwi:drafts"), disk.get("kiwi:stash")] as const
    disk.set("kiwi:drafts", JSON.stringify({ [old]: "from the older app" }))
    disk.set("kiwi:stash", JSON.stringify({ [old]: [{ text: "parked in the older app", at: 1 }] }))
    takeUnkept()
    const setItem = localStorage.setItem
    localStorage.setItem = (k, v) => {
      if (k === name) throw new Error("QuotaExceededError")
      setItem(k, v)
    }
    expect(await start("maya", name)).toBe("from the older app")
    localStorage.setItem = setItem
    expect(disk.get(name)).toBeUndefined()
    expect(takeUnkept()).toBe(true)
    expect(await start("jow", name)).toBeUndefined()
    expect(stashed()).not.toContain('"mc2-aaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb:jow:')
    here(as("maya"))
    for (const [i, one] of (["kiwi:drafts", "kiwi:stash"] as const).entries()) disk.set(one, was[i] ?? "{}")
  })

test("two fresh starts on what an older app saved, first one member, then another: the second finds nothing", async () => {
  const was = [disk.get("kiwi:drafts"), disk.get("kiwi:stash")] as const
  disk.set("kiwi:drafts", JSON.stringify({ [old]: "from the older app" }))
  disk.set("kiwi:stash", JSON.stringify({ [old]: [{ text: "parked in the older app", at: 1 }] }))
  expect(await start("maya")).toBe("from the older app")
  const afterMaya = stashed()
  expect(await start("jow")).toBeUndefined()
  expect(stashed()).toBe(afterMaya)
  here(as("maya"))
  expect(Object.keys(JSON.parse(afterMaya) as object)).toEqual([box()])
  for (const [i, name] of (["kiwi:drafts", "kiwi:stash"] as const).entries()) disk.set(name, was[i] ?? "{}")
})

test("another member of the same channel, on the same live page, sees no words and no pictures", () => {
  here(as("maya"))
  void forgetDrafts()
  expect(giveBack(box(), "for maya", [image], stashText)).toBe("composer")
  expect(seen()).toEqual(["for maya", [image]])
  here(as("jow"))
  expect(seen()).toEqual([undefined, undefined])
  expect(giveBack(box(), "mine", [], stashText)).toBe("composer")
  here(as("maya"))
  expect(seen()).toEqual(["for maya", [image]])
})

for (const [way, exit] of [
  ["losing the channel", leave],
  ["signing out", () => forgetUnsent()],
] as const)
  test(`${way} empties words and pictures, in memory and on disk`, async () => {
    here(as("maya"))
    void forgetDrafts()
    giveBack(box(), "for maya", [image], stashText)
    wordsBack(composerKey(CODE, general, 7), "words of a note", stashText)
    expect(disk.get("kiwi:drafts")).toContain("for maya")
    await exit()
    expect([drafts.size, attached.size]).toEqual([0, 0])
    expect(disk.get("kiwi:drafts")).toBeUndefined()
  })

test("losing the channel empties its stash too", async () => {
  here(as("maya"))
  stashText(box(), "parked for maya")
  expect(stashed()).toContain("parked for maya")
  await leave()
  expect(stashed()).not.toContain("parked for maya")
})
