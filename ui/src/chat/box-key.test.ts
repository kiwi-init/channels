import { afterAll, expect, test } from "bun:test"

import type { ChannelView, StoreSnapshot } from "@kiwi/secrets/secrets.ts"
import type { Upload, Where } from "~/model"

const CODE = `mc2-${"a".repeat(22)}-${"b".repeat(16)}`
const OTHER = `mc2-${"c".repeat(22)}-${"b".repeat(16)}`
const general: Where = { kind: "room", room: "general" }
const image: Upload = { name: "a.png", mime: "image/png", data: "AAAA" }

const disk = new Map<string, string>()
const localStorage = {
  getItem: (k: string) => disk.get(k) ?? null,
  setItem: (k: string, v: string) => void disk.set(k, v),
  removeItem: (k: string) => void disk.delete(k),
  key: (i: number) => [...disk.keys()][i] ?? null,
  get length() {
    return disk.size
  },
}
const as = (pk: string, code = CODE) => ({ code, label: "jow", pk, at: 1, access: { roomId: "room" } }) as unknown as ChannelView
let aside: ChannelView[] = []
const snapshot = (...channels: ChannelView[]) => ({ relayUrl: "", person: null, channels, aside, computers: [], phones: [], pending: [], personalities: [] }) as unknown as StoreSnapshot
let publish: (next: StoreSnapshot) => void = () => {}
const here = (...channels: ChannelView[]) => publish(snapshot(...channels))

const old = `${CODE}:${JSON.stringify(general)}:`
const left = `${OTHER}:${JSON.stringify(general)}:`
disk.set("kiwi:drafts", JSON.stringify({ [old]: "from the older app", [left]: "of a channel left before" }))
disk.set("kiwi:stash", JSON.stringify({ [old]: [{ text: "parked in the older app", at: 1 }] }))

const was = (["window", "localStorage"] as const).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
const cantForget = async (): Promise<object> => ({ ok: false, error: { kind: "other", message: "this bridge can't forget" } })
const channels = { request: cantForget, onPush: () => () => {}, onRestart: () => () => {} }
const kiwi = {
  channels,
  getSnapshot: () => snapshot(as("maya")),
  onStore: (on: typeof publish) => void (publish = on),
}
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: localStorage })
Object.defineProperty(globalThis, "window", { configurable: true, value: { kiwi, dispatchEvent: () => true, addEventListener() {}, localStorage } })

const { attached, composerKey, drafts, forgetDrafts, giveBack, wordsBack } = await import("~/chat/drafts")

const { linesNow, stashText } = await import("~/chat/stash")
const { takeOlder } = await import("~/chat/older")
const { forgetUnsent, olderTaken } = await import("~/live/unsent")
const { forgetChannel } = await import("@kiwi/channel/store.ts")

const box = () => composerKey(CODE, general)
const seen = () => [drafts.get(box()), attached.get(box())]
const onDisk = (what: "draft" | "stash") => [...disk].filter(([k]) => k.startsWith(`kiwi:${what}:`)).map(([, v]) => (JSON.parse(v) as { text: string }).text)
const stashed = (key = box()) => linesNow(key).map((line) => line.text)
const older = () => ["kiwi:drafts", "kiwi:stash"].filter((name) => disk.has(name))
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

test("what the older app saved is its member's, and a channel left before gives nothing", async () => {
  await olderTaken
  expect(drafts.get(box())).toBe("from the older app")
  expect([...drafts.values()]).toEqual(["from the older app"])
  expect(onDisk("draft")).toEqual(["from the older app"])
  expect([stashed(), onDisk("stash"), older()]).toEqual([["parked in the older app"], ["parked in the older app"], []])
  stashText(box(), "newer")
  expect(stashed()).toEqual(["newer", "parked in the older app"])
})

const leftBy = (room: string) => {
  const at = `${JSON.stringify({ kind: "room", room })}:`
  disk.set("kiwi:drafts", JSON.stringify({ [`${CODE}:${at}`]: "half a thought" }))
  disk.set("kiwi:stash", JSON.stringify({ [`${CODE}:${at}`]: [{ text: "parked", at: 1 }] }))
  return () => {
    const key = composerKey(CODE, { kind: "room", room })
    return [drafts.get(key), ...stashed(key)]
  }
}

test("when the first member's start can't save it again, it stays under their name: the next member finds nothing", async () => {
  here(as("maya"))
  const inRoom = leftBy("full")
  const { setItem } = localStorage
  localStorage.setItem = (k, v) => {
    if (/^kiwi:(draft|stash):/.test(k)) throw new Error("QuotaExceededError")
    setItem(k, v)
  }
  await takeOlder()
  expect([inRoom(), older()]).toEqual([
    ["half a thought", "parked"],
    ["kiwi:drafts", "kiwi:stash"],
  ])
  localStorage.setItem = setItem
  here(as("jow"))
  await takeOlder()
  expect(inRoom()).toEqual([undefined])
  here(as("maya"))
  await leave()
  expect(older()).toEqual([])
})

test("two starts on what an older app saved, first one member, then another: the second finds nothing", async () => {
  here(as("maya"))
  const inRoom = leftBy("starts")
  await takeOlder()
  expect(inRoom()).toEqual(["half a thought", "parked"])
  here(as("jow"))
  await takeOlder()
  expect([inRoom(), older()]).toEqual([[undefined], []])
  here(as("maya"))
})

test("leaving before the older words were taken over takes them along at once, in whatever form their box was named", () => {
  here(as("maya"))
  leftBy("leaving")
  const mine = composerKey(CODE, { kind: "room", room: "leaving too" })
  const ofJow = mine.replace("maya", "jow")
  disk.set("kiwi:drafts", JSON.stringify({ ...(JSON.parse(disk.get("kiwi:drafts") ?? "") as object), [mine]: "named with maya", [ofJow]: "of jow" }))
  void leave()
  expect([disk.has("kiwi:stash"), disk.get("kiwi:drafts")]).toEqual([false, JSON.stringify({ [ofJow]: "of jow" })])
  disk.delete("kiwi:drafts")
})

const elsewhere = JSON.stringify({ [left]: "of another channel" })
const refusing = (times: number) => {
  const { setItem } = localStorage
  localStorage.setItem = (k, v) => {
    if (k === "kiwi:drafts" && times-- > 0) throw new Error("QuotaExceededError")
    setItem(k, v)
  }
  return () => void (localStorage.setItem = setItem)
}

test("leaving doesn't touch a list with nothing of who leaves", () => {
  here(as("maya"))
  disk.set("kiwi:drafts", elsewhere)
  const works = refusing(Infinity)
  void leave()
  works()
  expect(disk.get("kiwi:drafts")).toBe(elsewhere)
  disk.delete("kiwi:drafts")
})

for (const [times, stays] of [
  [1, elsewhere],
  [2, undefined],
] as const)
  test(`leaving when the rest is refused ${times === 1 ? "once: it is written again, and somebody else's words stay" : "twice: the whole list goes"}`, () => {
    here(as("maya"))
    leftBy("refused")
    disk.set("kiwi:drafts", JSON.stringify({ ...(JSON.parse(disk.get("kiwi:drafts") ?? "") as object), [left]: "of another channel" }))
    const works = refusing(times)
    void leave()
    works()
    expect(disk.get("kiwi:drafts")).toBe(stays)
    disk.delete("kiwi:drafts")
  })

test("a channel that is set aside at the start gets its older words, and they are there when it is back", async () => {
  aside = [as("maya")]
  here()
  const inRoom = leftBy("aside")
  await takeOlder()
  expect(older()).toEqual([])
  aside = []
  here(as("maya"))
  expect(inRoom()).toEqual(["half a thought", "parked"])
})

test("words typed just before a channel is set aside are saved", () => {
  here(as("maya"))
  const key = composerKey(CODE, { kind: "room", room: "typing" })
  drafts.set(key, "typed just before")
  aside = [as("maya")]
  here()
  drafts.flush()
  expect(disk.get(`kiwi:draft:${key}`)).toContain("typed just before")
  aside = []
  here(as("maya"))
})

test("signing out takes the older words along at once", () => {
  here(as("maya"))
  leftBy("signing out")
  void forgetUnsent()
  expect(older()).toEqual([])
})

test("what another window wrote while the person was leaving goes once they are out", async () => {
  here(as("maya"))
  await forgetDrafts()
  const late = `kiwi:draft:${composerKey(CODE, { kind: "room", room: "late" })}`
  let wrote = 0
  channels.request = async () => {
    disk.set(late, JSON.stringify({ text: "from the other window", at: 1 }))
    wrote++
    here()
    return { ok: true, value: null }
  }
  await leave()
  channels.request = cantForget
  expect(wrote).toBe(1)
  expect(disk.has(late)).toBe(false)
  here(as("maya"))
})

test("nothing is written for who is no longer in the channel, and it waits for them to be back", async () => {
  here(as("maya"))
  await forgetDrafts()
  const key = composerKey(CODE, { kind: "room", room: "out" })
  drafts.set(key, "typed just before")
  here()
  drafts.flush()
  stashText(key, "came back late")
  expect([...disk.keys()].filter((k) => k.includes(key))).toEqual([])
  here(as("maya"))
  expect(drafts.isSaved(key)).toBe(true)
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
    expect(onDisk("draft")).toContain("for maya")
    await exit()
    expect([drafts.size, attached.size]).toEqual([0, 0])
    expect(onDisk("draft")).toEqual([])
  })

test("losing the channel empties its stash too", async () => {
  here(as("maya"))
  stashText(box(), "parked for maya")
  expect(stashed()).toContain("parked for maya")
  await leave()
  expect(stashed()).not.toContain("parked for maya")
})
