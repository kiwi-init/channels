import { describe, expect, test } from "bun:test"
import { MAX_BODY_LENGTH } from "@kiwi/core/protocol.ts"
import {
  arrived,
  attached,
  backWords,
  chooseReply,
  composerKey,
  drafts,
  forgetDrafts,
  giveBack,
  giveBackAs,
  isBoxEmpty,
  keptAttached,
  keptDrafts,
  replyBack,
  replyIn,
  tooLong,
  type FileShelf,
  wordsBack,
} from "~/chat/drafts"
import { replyByNumber, replyTo, resolved } from "~/chat/reply"
import type { Upload } from "~/model"
import { wrote } from "~/words"
import { keysHint } from "~/kit/keys"

const image: Upload = { name: "a.png", mime: "image/png", data: "AAAA" }

describe("giveBack", () => {
  test("an empty composer gets the text and the images back", () => {
    const key = composerKey("c1", { kind: "room", room: "general" })
    const stashed: string[] = []
    expect(giveBack(key, "the long message", [image], (_k, t) => stashed.push(t))).toBe("composer")
    expect(drafts.get(key)).toBe("the long message")
    expect(attached.get(key)).toEqual([image])
    expect(stashed).toEqual([])
  })

  test("a composer with new text keeps it, and the refused message goes to the stash", () => {
    const key = composerKey("c2", { kind: "dm", with: "owl" }, 12)
    drafts.set(key, "something new")
    const stashed: [string, string][] = []
    expect(giveBack(key, "the long message", [], (k, t) => stashed.push([k, t]))).toBe("stash")
    expect(drafts.get(key)).toBe("something new")
    expect(stashed).toEqual([[key, "the long message"]])
  })

  test("a composer holding only images counts as busy too", () => {
    const key = composerKey("c3", { kind: "task", task: 4 })
    attached.set(key, [image])
    expect(giveBack(key, "text", [], () => {})).toBe("stash")
  })

  test("the key matches the composer's: channel, place and thread", () => {
    expect(composerKey("c", { kind: "room", room: "general" })).toBe('c:{"kind":"room","room":"general"}:')
    expect(composerKey("c", { kind: "room", room: "general" }, 7)).toBe('c:{"kind":"room","room":"general"}:7')
  })
})

describe("the chosen reply", () => {
  const answer = (seq: number) => replyTo({ seq, from: "owl", at: 1, text: wrote("the plan"), where: { kind: "room", room: "general" } })
  const room = composerKey("r1", { kind: "room", room: "general" })
  const task = composerKey("r1", { kind: "task", task: 4 })
  const thread = composerKey("r1", { kind: "room", room: "general" }, 7)
  const otherThread = composerKey("r1", { kind: "room", room: "general" }, 8)

  test("every conversation, task and thread keeps its own, and taking one away leaves the others", () => {
    const all = [room, task, thread, otherThread]
    all.forEach((key, i) => chooseReply(key, answer(i + 1)))
    expect(all.map(replyIn)).toMatchObject([{ to: { seq: 1 } }, { to: { seq: 2 } }, { to: { seq: 3 } }, { to: { seq: 4 } }])
    chooseReply(task, null)
    expect(all.map(replyIn)).toMatchObject([{ to: { seq: 1 } }, null, { to: { seq: 3 } }, { to: { seq: 4 } }] as object[])
  })

  test("a box with only a chosen reply is in use, and leaving the channel takes its replies along", async () => {
    const other = composerKey("r2", { kind: "room", room: "general" })
    chooseReply(room, answer(1))
    chooseReply(other, answer(2))
    expect(await isBoxEmpty(room)).toBe(false)
    await forgetDrafts((key) => key.startsWith("r1:"))
    expect([replyIn(room), await isBoxEmpty(room)]).toEqual([null, true])
    expect(replyIn(other)).toMatchObject({ to: { seq: 2 } })
  })

  test("text that comes back never lands beside a reply chosen meanwhile", () => {
    const stashed: string[] = []
    drafts.set(room, "")
    chooseReply(room, answer(2))
    expect(giveBack(room, "refused", [], (_k, words) => stashed.push(words))).toBe("stash")
    wordsBack(room, "from before the restart", (_k, words) => stashed.push(words))
    expect([stashed, drafts.get(room)]).toEqual([["refused", "from before the restart"], ""])
    expect(replyIn(room)).toMatchObject({ to: { seq: 2 } })
    chooseReply(room, null)
  })

  test("it holds whom it answers, not the words", () => {
    chooseReply(room, answer(3))
    expect(replyIn(room)).toEqual({ kind: "message", to: { seq: 3, from: "owl" }, excerpt: null })
    chooseReply(room, null)
  })

  test("a message named by its number: the loaded one, the bare number when it isn't loaded, none when it stands in another place", () => {
    const general = { kind: "room", room: "general" } as const
    const at = (seq: number, id: string) => ({ seq, from: "owl", at: 1, text: wrote("x"), where: { kind: "room", room: id } }) as const
    const messages = [at(4, "general"), at(5, "hut")]
    expect(replyByNumber(messages, 4, general)).toEqual({ kind: "message", to: { seq: 4, from: "owl" }, excerpt: null })
    expect(replyByNumber(messages, 3, general)).toEqual({ kind: "message", to: { seq: 3 }, excerpt: null })
    expect(replyByNumber(messages, 5, general)).toBeNull()
  })

  test("chosen by its number while it wasn't loaded, a message of another room shows nothing once that room is loaded", () => {
    const general = { kind: "room", room: "general" } as const
    const hut = { kind: "room", room: "hut" } as const
    const secret = { seq: 5, from: "owl", at: 1, text: wrote("only for the hut"), where: hut }
    chooseReply(room, replyByNumber([], 5, general))
    const seq = 5
    expect(replyIn(room)).toEqual({ kind: "message", to: { seq }, excerpt: null })
    expect(resolved([], seq, general)).toEqual({ state: "unloaded" })
    expect(resolved([secret], seq, general)).toEqual({ state: "elsewhere" })
    expect(resolved([secret], seq, hut)).toEqual({ state: "here", m: secret })
    expect(resolved([{ ...secret, deleted: true }], seq, hut)).toEqual({ state: "deleted" })
    chooseReply(room, null)
  })

  test("a message that came back takes the chosen reply over, and lets go of it when it arrives after all", () => {
    giveBackAs({ id: "x1", replyTo: 1 }, room, "ship it", [])
    chooseReply(room, answer(9))
    expect(replyBack(room)).toBe(9)
    arrived(room, "x1")
    expect([drafts.get(room), replyIn(room)]).toEqual(["", null])
  })
})

describe("tooLong", () => {
  test("names the length, how much is over and the limit", () => {
    expect(tooLong("x".repeat(MAX_BODY_LENGTH))).toBeNull()
    expect(tooLong("x".repeat(MAX_BODY_LENGTH + 1234))).toBe("Too long to send: 101,234 characters, 1,234 over the 100,000 limit")
  })
})

describe("backWords", () => {
  test("says where the message went, and when images couldn't come along", () => {
    expect(backWords("too big", "composer", 2)).toBe("Not sent: too big. It's back in the composer.")
    expect(backWords("too big", "stash", 0)).toBe(`Not sent: too big. It's in the stash: ${keysHint("S", true)} brings it back.`)
    expect(backWords("too big", "stash", 1)).toBe(`Not sent: too big. It's in the stash: ${keysHint("S", true)} brings it back; its image didn't fit in the stash.`)
  })
})

const shelf = () => {
  const box = new Map<string, string>()
  let writes = 0
  return {
    getItem: (k: string) => box.get(k) ?? null,
    setItem: (k: string, v: string) => {
      writes++
      box.set(k, v)
    },
    removeItem: (k: string) => void box.delete(k),
    key: (i: number) => [...box.keys()][i] ?? null,
    get length() {
      return box.size
    },
    box,
    writes: () => writes,
  }
}

describe("a draft survives a quit, an update or a crash (T1756)", () => {
  test("what was typed is there after a restart, per composer", () => {
    const on = shelf()
    const before = keptDrafts(on)
    const general = composerKey("c9", { kind: "room", room: "general" })
    const dm = composerKey("c9", { kind: "dm", with: "owl" })
    before.set(general, "half a thought")
    before.set(dm, "for owl")
    before.flush()
    const after = keptDrafts(on)
    expect(after.get(general)).toBe("half a thought")
    expect(after.get(dm)).toBe("for owl")
  })

  test("a sent or cleared draft doesn't come back", () => {
    const on = shelf()
    const before = keptDrafts(on)
    const key = composerKey("c9", { kind: "room", room: "general" })
    before.set(key, "sent soon")
    before.flush()
    before.set(key, "")
    before.flush()
    expect(keptDrafts(on).has(key)).toBe(false)
    expect(on.box.size).toBe(0)
  })

  test("a typed answer that is only held is still saved, and leaves once it has gone out", () => {
    const on = shelf()
    const before = keptDrafts(on)
    const key = composerKey("c9", { kind: "room", room: "general" })
    before.set(key, "only on the runner")
    const loan = before.lend(key)
    expect(before.get(key)).toBe("")
    expect(keptDrafts(on).get(key)).toBe("only on the runner")
    before.set(key, "and another thing")
    before.flush()
    expect(keptDrafts(on).get(key)).toBe("only on the runner\n\nand another thing")
    loan.gone()
    before.flush()
    expect(keptDrafts(on).get(key)).toBe("and another thing")
    expect(loan.back()).toBe(false)
  })

  test("a sent draft doesn't come back when the page dies right after sending", () => {
    const on = shelf()
    const before = keptDrafts(on)
    const key = composerKey("c9", { kind: "room", room: "general" })
    before.set(key, "sent soon")
    before.flush()
    before.set(key, "")
    expect(keptDrafts(on).has(key)).toBe(false)
  })

  test("junk or no storage starts empty", () => {
    const on = shelf()
    on.setItem("kiwi:draft:k", "{not json")
    on.setItem("kiwi:draft:l", JSON.stringify({ text: 5, at: 1 }))
    expect(keptDrafts(on).size).toBe(0)
    expect(keptDrafts(null).set("k", "v").get("k")).toBe("v")
  })

  test("two windows only touch the boxes they change themselves", () => {
    const on = shelf()
    const first = keptDrafts(on)
    const second = keptDrafts(on)
    first.set("a", "from the first")
    first.set("b", "old words")
    first.flush()
    second.set("b", "from the second")
    second.flush()
    first.set("a", "from the first, longer")
    first.flush()
    const after = keptDrafts(on)
    expect([after.get("a"), after.get("b")]).toEqual(["from the first, longer", "from the second"])
  })

  test("a disk that is full keeps the draft in memory, touches no other, and writes it with the next change", () => {
    const on = shelf()
    const before = keptDrafts(on)
    before.set("other", "stays")
    before.flush()
    const { setItem } = on
    on.setItem = () => {
      throw new Error("QuotaExceededError")
    }
    before.set("k", "half a thought")
    expect(before.isSaved("k")).toBe(false)
    expect(before.get("k")).toBe("half a thought")
    expect([...keptDrafts(on)]).toEqual([["other", "stays"]])
    on.setItem = setItem
    before.set("l", "next")
    expect(before.isSaved("k")).toBe(true)
    expect(keptDrafts(on).size).toBe(3)
  })
})

describe("typing doesn't write storage on every key (issue 2069)", () => {
  test("a burst of keys is one write, a little later", async () => {
    const on = shelf()
    const kept = keptDrafts(on, 10)
    for (const text of ["h", "he", "hel", "hell", "hello"]) kept.set("k", text)
    expect(kept.get("k")).toBe("hello")
    expect(on.writes()).toBe(0)
    await new Promise((r) => setTimeout(r, 40))
    expect(on.writes()).toBe(1)
    expect(keptDrafts(on).get("k")).toBe("hello")
  })

  test("leaving the page writes what is still waiting, once", () => {
    const on = shelf()
    const kept = keptDrafts(on)
    kept.set("k", "not yet on disk")
    kept.flush()
    kept.flush()
    expect(on.writes()).toBe(1)
    expect(keptDrafts(on).get("k")).toBe("not yet on disk")
  })
})

describe("saved drafts stay within a cap", () => {
  test("the 50 newest are kept, and typing in an old one makes it new again", () => {
    const on = shelf()
    const kept = keptDrafts(on)
    for (let i = 0; i < 60; i++) kept.set(`k${i}`, `draft ${i}`)
    kept.set("k3", "touched again")
    kept.flush()
    const after = keptDrafts(on)
    expect(after.size).toBe(50)
    expect(after.get("k3")).toBe("touched again")
    expect(after.has("k10")).toBe(false)
    expect(after.get("k59")).toBe("draft 59")
  })

  test("what was just written is never the one that goes, also when the clock went back", () => {
    const on = shelf()
    const ahead = Date.now() + 86_400_000
    for (let i = 0; i < 50; i++) on.setItem(`kiwi:draft:k${i}`, JSON.stringify({ text: `draft ${i}`, at: ahead + i }))
    const kept = keptDrafts(on)
    kept.set("new", "typed now")
    expect(kept.isSaved("new")).toBe(true)
    kept.set("newer", "typed after it")
    expect(kept.isSaved("newer")).toBe(true)
    const after = keptDrafts(on)
    expect([after.size, after.get("new"), after.has("k0"), after.has("k1"), after.has("k2")]).toEqual([50, "typed now", false, false, true])
  })

  test("a draft counts as saved only when it is there", () => {
    const on = shelf()
    const kept = keptDrafts(on)
    on.setItem = () => {}
    kept.set("k", "nobody wrote this down")
    expect(kept.isSaved("k")).toBe(false)
    const nowhere = keptDrafts(null)
    nowhere.set("k", "only in memory")
    expect([nowhere.isSaved("k"), nowhere.hasDisk()]).toEqual([false, false])
    expect([kept.takeIn("l", "nor this", 1), keptDrafts(null).takeIn("l", "nor this", 1)]).toEqual([false, false])
  })

  test("a draft too big for the budget stays in memory, and the others are still saved", () => {
    const on = shelf()
    const kept = keptDrafts(on)
    kept.set("small", "fits")
    kept.set("huge", "x".repeat(1_000_001))
    kept.flush()
    expect(kept.get("huge")?.length).toBe(1_000_001)
    const after = keptDrafts(on)
    expect(after.has("huge")).toBe(false)
    expect(after.get("small")).toBe("fits")
  })
})

describe("attached images survive a reload and a quit (T1756)", () => {
  const disk = () => {
    const rows = new Map<string, unknown>()
    const on: FileShelf = {
      all: async () => [...rows],
      put: async (key, kept) => void rows.set(key, kept),
      drop: async (key) => void rows.delete(key),
    }
    return { on, rows }
  }

  test("images attached before are back after a restart, and the composer is told", async () => {
    const { on } = disk()
    const before = keptAttached(on)
    before.set("k", [image])
    await before.settled()
    let told = 0
    const after = keptAttached(on, () => told++)
    expect(after.get("k")).toBeUndefined()
    await after.settled()
    expect(after.get("k")).toEqual([image])
    expect(told).toBe(1)
  })

  test("sent or removed images don't come back", async () => {
    const { on, rows } = disk()
    const before = keptAttached(on)
    before.set("k", [image])
    before.delete("k")
    await before.settled()
    expect(rows.size).toBe(0)
    const after = keptAttached(on)
    await after.settled()
    expect(after.has("k")).toBe(false)
  })

  test("what was attached or removed while the disk was still loading wins", async () => {
    const { on } = disk()
    const before = keptAttached(on)
    before.set("changed", [image])
    before.set("removed", [image])
    await before.settled()
    const newer: Upload = { name: "b.png", mime: "image/png", data: "BBBB" }
    const after = keptAttached(on)
    after.set("changed", [newer])
    after.delete("removed")
    await after.settled()
    expect(after.get("changed")).toEqual([newer])
    expect(after.has("removed")).toBe(false)
    const again = keptAttached(on)
    await again.settled()
    expect(again.get("changed")).toEqual([newer])
    expect(again.has("removed")).toBe(false)
  })

  test("only the 20 newest composers keep images, and junk rows are dropped", async () => {
    const { on, rows } = disk()
    const before = keptAttached(on)
    for (let i = 0; i < 25; i++) before.set(`k${i}`, [image])
    await before.settled()
    expect(rows.size).toBe(20)
    rows.set("junk", { files: "nope" })
    for (let i = 0; i < 5; i++) rows.set(`old${i}`, { files: [image], at: i })
    const after = keptAttached(on)
    await after.settled()
    expect(after.size).toBe(20)
    expect(after.has("k24")).toBe(true)
    expect(after.has("old0")).toBe(false)
    expect(rows.has("junk")).toBe(false)
    expect(rows.size).toBe(20)
  })

  test("they carry their owner, and nobody else in that channel gets them", async () => {
    const { on, rows } = disk()
    const as = (owner: string, since = 0) =>
      keptAttached(
        on,
        () => {},
        Promise.resolve(true),
        () => ({ owner, since })
      )
    const maya = as("room\nmaya")
    maya.set("k", [image])
    await maya.settled()
    expect(rows.get("k")).toMatchObject({ owner: "room\nmaya" })
    const jow = as("room\njow")
    await jow.settled()
    expect(jow.has("k")).toBe(false)
    const again = as("room\nmaya")
    await again.settled()
    expect(again.get("k")).toEqual([image])
  })

  test("those an older app saved without an owner are shown only to who was a member by then", async () => {
    const { on, rows } = disk()
    rows.set("k", { files: [image], at: 50 })
    const since = async (at: number) => {
      const kept = keptAttached(
        on,
        () => {},
        Promise.resolve(true),
        () => ({ owner: "room\njow", since: at })
      )
      await kept.settled()
      return kept.has("k")
    }
    expect([await since(10), await since(60), await since(0)]).toEqual([true, false, true])
  })

  test("a disk that refuses keeps the images in memory", async () => {
    const on: FileShelf = { all: () => Promise.reject(new Error("blocked")), put: () => Promise.reject(new Error("full")), drop: () => Promise.reject(new Error("full")) }
    const kept = keptAttached(on)
    kept.set("k", [image])
    await kept.settled()
    expect(kept.get("k")).toEqual([image])
  })
})

describe("what a message takes along when it goes out (#3603)", () => {
  const disk = () => {
    const rows = new Map<string, unknown>()
    const on: FileShelf = { all: async () => [...rows], put: async (key, kept) => void rows.set(key, kept), drop: async (key) => void rows.delete(key) }
    return { on, rows }
  }

  test("lent images leave the box at once and the disk only when the message has them", async () => {
    const { on, rows } = disk()
    const kept = keptAttached(on)
    kept.set("k", [image])
    kept.lend("k")
    await kept.settled()
    expect([kept.has("k"), rows.has("k")]).toEqual([false, true])
    kept.sent("k")
    await kept.settled()
    expect(rows.has("k")).toBe(false)
  })

  test("images attached after it stay", async () => {
    const { on, rows } = disk()
    const kept = keptAttached(on)
    kept.set("k", [image])
    kept.lend("k")
    kept.set("k", [{ ...image, name: "next.png" }])
    kept.sent("k")
    await kept.settled()
    expect([kept.get("k")?.[0]?.name, rows.has("k")]).toEqual(["next.png", true])
  })

  test("words that come back go into an empty box, else to the stash", () => {
    const key = composerKey("back", { kind: "task", task: 1 })
    const stashed: string[] = []
    const stash = (_key: string, text: string) => void stashed.push(text)
    wordsBack(key, "see the board", stash)
    expect(drafts.get(key)).toBe("see the board")
    wordsBack(key, "and the notes", stash)
    expect([drafts.get(key), ...stashed]).toEqual(["see the board", "and the notes"])
  })
})

describe("whether a box is free", () => {
  test("words another window saved count, without showing here", () => {
    const disk = new Map<string, string>()
    const on = {
      get length() {
        return disk.size
      },
      key: (i: number) => [...disk.keys()][i] ?? null,
      getItem: (k: string) => disk.get(k) ?? null,
      setItem: (k: string, v: string) => void disk.set(k, v),
      removeItem: (k: string) => void disk.delete(k),
    }
    const [here, there] = [keptDrafts(on, 0), keptDrafts(on, 0)]
    expect(here.isFree("box")).toBe(true)
    there.set("box", "written there")
    there.flush()
    expect([here.isFree("box"), here.get("box")]).toEqual([false, undefined])
    there.set("box", "")
    expect(here.isFree("box")).toBe(true)
  })

  test("files another window saved count, and a write the disk refused is no saved file", async () => {
    const rows = new Map<string, unknown>()
    let isFull = false
    const on: FileShelf = {
      all: async () => [...rows],
      put: async (key, kept) => {
        if (isFull) throw new Error("full")
        rows.set(key, kept)
      },
      drop: async (key) => void rows.delete(key),
    }
    const [here, there] = [keptAttached(on), keptAttached(on)]
    const file = { name: "a.png", mime: "image/png", data: "cG5n" }
    await here.settled()
    expect(await here.isFree("box")).toBe(true)
    there.set("box", [file])
    expect(await there.isSaved("box")).toBe(true)
    expect([await here.isFree("box"), here.has("box")]).toEqual([false, false])
    isFull = true
    here.set("other", [file])
    expect(await here.isSaved("other")).toBe(false)
    expect(await keptAttached(null).isSaved("box")).toBe(false)
  })
})
