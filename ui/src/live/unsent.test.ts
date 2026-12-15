import { afterEach, describe, expect, test } from "bun:test"
import { wordsRaw } from "~/words"
import { fold, type Roster } from "@kiwi/core/state.ts"
import { inFeed, postedBlocks } from "~/chat/doc/posted"
import { messagesOf, type Pending } from "~/live/map"
import { capUnsent, changeUnsent, landedOut, newSendId, nextUnsentKey, ownMedia, resendDue, resendOf, restoreUnsent, retryUnsent, unsentIn } from "~/live/unsent"

const where: Pending["where"] = { kind: "room", room: "general" }
const pending = (key: number, text: string, failed?: string): Pending => ({ key, where, text, at: 1, ...(failed ? { failed } : {}) })

describe("unsent messages outlive the open channel (T946)", () => {
  test("a failed message is still there when its channel opens again", () => {
    const key = nextUnsentKey()
    changeUnsent("room-a", (list) => [...list, pending(key, "the deploy is done", "offline")])
    expect(unsentIn("room-a").map((p) => [p.text, p.failed])).toEqual([["the deploy is done", "offline"]])
    expect(unsentIn("room-b")).toEqual([])
    changeUnsent("room-a", (list) => list.filter((p) => p.key !== key))
    expect(unsentIn("room-a")).toEqual([])
  })

  test("keys stay unique across channels and remounts", () => {
    const a = nextUnsentKey()
    const b = nextUnsentKey()
    expect(b).toBeGreaterThan(a)
  })
})

describe("retrying a failed doc line keeps its block (T1465)", () => {
  const roster: Roster = [{ name: "jow", pk: "pk-jow", owner: true, at: 0, active: true, kind: "human" }]
  const pictures = { get: () => ({ spot: "", alt: "", state: "waiting" as const }) }
  const block = { th: "th1", id: "b1" }
  const places = (list: Pending[]) => {
    const rows = messagesOf(fold([], roster, 0), [], "jow", new Map(), pictures, list)
    const posted = postedBlocks(rows)
    return { feed: rows.filter((m) => inFeed(m, true)).map((m) => wordsRaw(m.text)), fromDoc: posted.has(block.id) ? [] : [block.id] }
  }

  test("the retried line keeps everything it was sent with, its block too", () => {
    const failed: Pending = { key: 1, where, text: "ship it", at: 1, failed: "offline", inThread: 7, replyTo: 5, block }
    expect(resendOf(failed)).toEqual({ inThread: 7, replyTo: 5, block, first: 1 })
  })

  test("a line's pictures and files go on its message as pointers, and on its retry too", () => {
    const ref = { id: "b".repeat(32), key: "k".repeat(43), size: 4 }
    const media = { imgs: [{ name: "shot.png", mime: "image/png", ref }], files: [{ name: "notes.pdf", mime: "application/pdf", size: 4, pieces: [ref] }] }
    expect(ownMedia(media)).toEqual({ imgs: [{ name: "shot.png", mime: "image/png", ref }], files: [{ name: "notes.pdf", mime: "application/pdf", size: 4, pieces: [ref] }] })
    expect(ownMedia({ imgs: [], files: [] })).toEqual({})
    expect(ownMedia(undefined)).toEqual({})
    const failed: Pending = { key: 1, where, text: "the notes", at: 1, failed: "offline", block, media }
    expect(resendOf(failed)).toEqual({ block, media, first: 1 })
  })

  test("the line shows in one place before, during and after the retry", () => {
    const failed: Pending = { key: 1, where, text: "ship it", at: 1, failed: "offline", block }
    expect(places([failed])).toEqual({ feed: ["ship it"], fromDoc: [] })
    const again = resendOf(failed)
    const retrying: Pending = { key: 2, where, text: failed.text, at: 2, ...again }
    expect(places([retrying])).toEqual({ feed: [], fromDoc: [block.id] })
    expect(places([{ ...retrying, failed: "offline" }])).toEqual({ feed: ["ship it"], fromDoc: [] })
  })
})

describe("retrying a comment that failed to send (T2680)", () => {
  const image = { name: "board.png", mime: "image/png", data: "iVBORw0KGgo=" }
  const spec = { kind: "room", room: "general" } as Pending["where"]
  const failed: Pending = { key: 3, where: spec, text: "the dialog I have in mind", at: 1, failed: "offline", inThread: 150, images: [image] }

  test("it posts once, to the spec's thread, carrying its image", async () => {
    const posts: unknown[] = []
    const dropped: number[] = []
    const seq = await retryUnsent(
      [pending(1, "other"), failed],
      3,
      (key) => void dropped.push(key),
      async (where, text, extras) => {
        posts.push({ where, text, extras })
        return 9
      }
    )
    expect(seq).toBe(9)
    expect(dropped).toEqual([3])
    expect(posts).toEqual([{ where: spec, text: "the dialog I have in mind", extras: { inThread: 150, images: [image], first: 1 } }])
  })

  test("a retry that fails again is posted once and hands the error back", async () => {
    let posts = 0
    const tried = retryUnsent(
      [failed],
      3,
      () => {},
      async () => {
        posts += 1
        throw new Error("offline")
      }
    )
    await expect(tried).rejects.toThrow("offline")
    expect(posts).toBe(1)
  })

  test("a comment already gone isn't posted", async () => {
    let posts = 0
    await expect(
      retryUnsent(
        [],
        3,
        () => {},
        async () => ++posts
      )
    ).rejects.toThrow("that message is gone")
    expect(posts).toBe(0)
  })
})

describe("a failed message outlives a restart, a reload or a UI swap (T1755)", () => {
  const image = { name: "board.png", mime: "image/png", data: "iVBORw0KGgo=" }
  const disk = (room = 1_000_000) => {
    const held = new Map<string, string>()
    return {
      held,
      getItem: (k: string) => held.get(k) ?? null,
      setItem: (k: string, v: string) => {
        if (v.length > room) throw new Error("QuotaExceededError")
        held.set(k, v)
      },
    }
  }
  afterEach(() => restoreUnsent(null))

  test("it comes back with its words, where it was going, its reply and its image", () => {
    const on = disk()
    restoreUnsent(on)
    const key = nextUnsentKey()
    const failed: Pending = { key, where: { kind: "dm", with: "maya" }, text: "the deploy is done", at: 5, failed: "offline", inThread: 7, replyTo: 5, images: [image], block: { th: "th1", id: "b1" } }
    changeUnsent("room-a", (list) => [...list, failed])
    restoreUnsent(on)
    expect(unsentIn("room-a")).toEqual([failed])
    expect(nextUnsentKey()).toBeGreaterThan(key)
  })

  test("a landed message, or one on its way with no id to send it again under, isn't brought back, so it can't post twice", () => {
    const on = disk()
    restoreUnsent(on)
    changeUnsent("room-a", () => [pending(1, "on its way"), { ...pending(2, "landed"), seq: 40, id: "b" }, pending(3, "failed", "offline")])
    restoreUnsent(on)
    expect(unsentIn("room-a").map((p) => p.text)).toEqual(["failed"])
  })

  test("a message still on its way when the window reloads comes back, to be sent again under the same id", () => {
    const on = disk()
    restoreUnsent(on)
    changeUnsent("room-a", () => [{ ...pending(1, "sent just before the reload"), id: "a" }])
    restoreUnsent(on)
    expect(unsentIn("room-a")).toEqual([{ ...pending(1, "sent just before the reload"), id: "a", resend: true }])
  })

  test("once the relay has it, it's no longer kept for a reload", () => {
    const on = disk()
    restoreUnsent(on)
    changeUnsent("room-a", () => [{ ...pending(1, "on its way"), id: "a" }])
    changeUnsent("room-a", (list) => list.map((p) => ({ ...p, seq: 41 })))
    restoreUnsent(on)
    expect(unsentIn("room-a")).toEqual([])
  })

  test("one on its way with its pictures inline isn't kept, so the disk holds no pictures for it", () => {
    const on = disk()
    restoreUnsent(on)
    changeUnsent("room-a", () => [{ ...pending(1, "see the board"), id: "a", images: [image] }])
    restoreUnsent(on)
    expect(unsentIn("room-a")).toEqual([])
  })

  test("discarding or sending it clears it from the disk too", () => {
    const on = disk()
    restoreUnsent(on)
    changeUnsent("room-a", () => [pending(1, "failed", "offline")])
    changeUnsent("room-a", (list) => list.filter((p) => p.key !== 1))
    restoreUnsent(on)
    expect(unsentIn("room-a")).toEqual([])
  })

  test("a full disk keeps the words and says the images are gone", () => {
    const on = disk(200)
    restoreUnsent(on)
    changeUnsent("room-a", () => [{ ...pending(1, "see the board", "offline"), images: [{ ...image, data: "A".repeat(500) }] }])
    restoreUnsent(on)
    expect(unsentIn("room-a")).toEqual([{ ...pending(1, "see the board", "offline"), images: [], lostImages: true }])
  })

  test("junk on the disk is no failed messages, never a crash", () => {
    for (const junk of ["{", "[1]", JSON.stringify({ "room-a": [{ key: "1", text: 2 }, null, { ...pending(4, "x", "offline"), where: { kind: "theirs" } }] })]) {
      const on = disk()
      on.held.set("kiwi:unsent", junk)
      restoreUnsent(on)
      expect(unsentIn("room-a")).toEqual([])
    }
  })

  test("the cap drops the oldest landed lines, never a failed one or one on its way", () => {
    const list = [pending(1, "failed", "offline"), { ...pending(2, "landed"), seq: 40 }, pending(3, "on its way"), { ...pending(4, "landed too"), seq: 41 }, pending(5, "new")]
    expect(capUnsent(list, 3).map((p) => p.key)).toEqual([1, 3, 5])
    expect(capUnsent(list, 4).map((p) => p.key)).toEqual([1, 3, 4, 5])
    expect(capUnsent(list, 1).map((p) => p.key)).toEqual([1, 3, 5])
  })
})

describe("failed messages send themselves when the connection is back (T1755)", () => {
  const NOW = 10 * 60 * 60_000
  const at = (key: number, text: string, failed: string, ago = 60_000): Pending => ({ ...pending(key, text, failed), at: NOW - ago })
  const sends = (room: string, fail: (key: number) => unknown = () => null) => {
    const sent: number[] = []
    const retry = async (key: number): Promise<number> => {
      sent.push(key)
      const err = fail(key)
      if (err) throw err
      changeUnsent(room, (list) => list.filter((p) => p.key !== key))
      return key
    }
    return { sent, retry }
  }
  afterEach(() => restoreUnsent(null))

  test("each recent one is sent once, oldest first; lines on their way are left alone", async () => {
    changeUnsent("r1", () => [at(1, "first", "offline"), pending(2, "on its way"), at(3, "second", "offline")])
    const { sent, retry } = sends("r1")
    await resendDue("r1", NOW, retry)
    expect(sent).toEqual([1, 3])
    expect(unsentIn("r1").map((p) => p.key)).toEqual([2])
  })

  test("an old one, one over today's limit and one that lost its images wait for your Retry", async () => {
    changeUnsent("r2", () => [
      at(1, "from yesterday", "offline", 2 * 60 * 60_000),
      at(2, "over", "you've sent today's 1,000 messages"),
      { ...at(3, "no picture", "offline"), lostImages: true as const },
      at(4, "fresh", "offline"),
    ])
    const { sent, retry } = sends("r2")
    await resendDue("r2", NOW, retry)
    expect(sent).toEqual([4])
  })

  test("still offline: it stops at the first failure and the rest wait for the next reconnect", async () => {
    changeUnsent("r3", () => [at(1, "first", "offline"), at(2, "second", "offline")])
    const { sent, retry } = sends("r3", () => new Error("offline"))
    await resendDue("r3", NOW, retry)
    expect(sent).toEqual([1])
  })

  test("a refused one doesn't hold back the next", async () => {
    changeUnsent("r4", () => [at(1, "too long", "offline"), at(2, "fine", "offline")])
    const { sent, retry } = sends("r4", (key) => (key === 1 ? { _tag: "Rejected", message: "too long" } : null))
    await resendDue("r4", NOW, retry)
    expect(sent).toEqual([1, 2])
  })

  test("one cut short by a reload is sent again like a failed one, and a landed one is dropped", async () => {
    changeUnsent("r8", () => [
      { ...pending(1, "cut short"), at: NOW - 1000, id: "a", resend: true as const },
      { ...pending(2, "made it before the reload"), at: NOW - 1000, id: "b", resend: true as const },
    ])
    const { sent, retry } = sends("r8")
    await resendDue("r8", NOW, retry, new Set(["b"]))
    expect(sent).toEqual([1])
    expect(unsentIn("r8")).toEqual([])
  })

  test("two reconnects in a row don't send the same message twice", async () => {
    changeUnsent("r5", () => [at(1, "first", "offline"), at(2, "second", "offline")])
    const { sent, retry } = sends("r5")
    await Promise.all([resendDue("r5", NOW, retry), resendDue("r5", NOW, retry)])
    expect(sent).toEqual([1, 2])
  })
})

describe("a retry can't deliver the message twice (T1760)", () => {
  test("every retry carries the id the line was first sent with, and when that was", () => {
    const id = newSendId()
    expect(id).toMatch(/^[A-Za-z0-9_-]{16,64}$/)
    const failed: Pending = { key: 1, where, text: "ship it", at: 9, failed: "offline", id }
    expect(resendOf(failed)).toEqual({ id, first: 9 })
    expect(resendOf({ ...failed, at: 20, first: 9 })).toEqual({ id, first: 9 })
  })

  test("a failed line whose message is already in the feed is dropped, the others stay", () => {
    const list: Pending[] = [
      { ...pending(1, "arrived after all", "offline"), id: "a" },
      { ...pending(2, "never left", "offline"), id: "b" },
      { ...pending(3, "on its way"), id: "c" },
      pending(4, "old line with no id", "offline"),
    ]
    expect(landedOut(list, new Set(["a", "c"])).map((p) => p.key)).toEqual([2, 3, 4])
    expect(landedOut(list, new Set(["z"]))).toBe(list)
  })

  test("a line that landed while it looked failed is forgotten, not sent again", async () => {
    changeUnsent("r7", () => [
      { ...pending(1, "arrived after all", "offline"), at: Date.now(), id: "a" },
      { ...pending(2, "never left", "offline"), at: Date.now(), id: "b" },
    ])
    const sent: number[] = []
    await resendDue(
      "r7",
      Date.now(),
      async (key) => {
        sent.push(key)
        changeUnsent("r7", (list) => list.filter((p) => p.key !== key))
        return key
      },
      new Set(["a"])
    )
    expect(sent).toEqual([2])
    expect(unsentIn("r7")).toEqual([])
    restoreUnsent(null)
  })

  test("a line that keeps failing stops sending itself 50 minutes after its first try, not its last", async () => {
    const NOW = 10 * 60 * 60_000
    changeUnsent("r6", () => [
      { ...pending(1, "retried a minute ago", "offline"), at: NOW - 60_000, first: NOW - 51 * 60_000 },
      { ...pending(2, "recent", "offline"), at: NOW - 60_000, first: NOW - 49 * 60_000 },
    ])
    const sent: number[] = []
    await resendDue("r6", NOW, async (key) => {
      sent.push(key)
      changeUnsent("r6", (list) => list.filter((p) => p.key !== key))
      return key
    })
    expect(sent).toEqual([2])
    restoreUnsent(null)
  })
})
