import { afterEach, describe, expect, jest, spyOn, test } from "bun:test"
import { wordsRaw } from "~/words"
import { fold, type Roster } from "@kiwi/core/state.ts"
import { inFeed, postedBlocks } from "~/chat/doc/posted"
import { composerKey, drafts } from "~/chat/drafts"
import * as toasts from "~/kit/toasts"
import { messagesOf, type Pending } from "~/live/map"
import {
  capUnsent,
  changeUnsent,
  forgetUnsent,
  leaveUnsent,
  landedOut,
  newSendId,
  nextUnsentKey,
  onRecord,
  openUnsent,
  ownMedia,
  nextResend,
  resendDue,
  resendOf,
  restoreUnsent,
  retryUnsent,
  returnUnsent,
  settleLeaving,
  stoppedBy,
  unsentIn,
  withoutLost,
  withRow,
} from "~/live/unsent"
import { hasLeft } from "~/live/unsent-exit"
import { ownerOf, placeOf, rowIn, withoutImages, type RecordShelf, type TextShelf } from "~/live/unsent-shelf"
import type { SendExtras } from "~/model"

const where: Pending["where"] = { kind: "room", room: "general" }
const seat = (room: string) => ownerOf(room, "pk")
const pending = (key: number, text: string, failed?: string): Pending => ({ key, id: `p${key}`, where, text, at: 1, ...(failed ? { failed } : {}) })

describe("unsent messages outlive the open channel (T946)", () => {
  test("a failed message is still there when its channel opens again", () => {
    const key = nextUnsentKey()
    changeUnsent(seat("room-a"), (list) => [...list, pending(key, "the deploy is done", "offline")])
    expect(unsentIn(seat("room-a")).map((p) => [p.text, p.failed])).toEqual([["the deploy is done", "offline"]])
    expect(unsentIn(seat("room-b"))).toEqual([])
    changeUnsent(seat("room-a"), (list) => list.filter((p) => p.key !== key))
    expect(unsentIn(seat("room-a"))).toEqual([])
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
    const failed: Pending = { key: 1, id: "x", where, text: "ship it", at: 1, failed: "offline", inThread: 7, replyTo: 5, block }
    expect(resendOf(failed)).toEqual({ id: "x", inThread: 7, replyTo: 5, block, first: 1 })
  })

  test("a line's pictures and files go on its message as pointers, and on its retry too", () => {
    const ref = { id: "b".repeat(32), key: "k".repeat(43), size: 4 }
    const media = { imgs: [{ name: "shot.png", mime: "image/png", ref }], files: [{ name: "notes.pdf", mime: "application/pdf", size: 4, pieces: [ref] }] }
    expect(ownMedia(media)).toEqual({ imgs: [{ name: "shot.png", mime: "image/png", ref }], files: [{ name: "notes.pdf", mime: "application/pdf", size: 4, pieces: [ref] }] })
    expect(ownMedia({ imgs: [], files: [] })).toEqual({})
    expect(ownMedia(undefined)).toEqual({})
    const failed: Pending = { key: 1, id: "x", where, text: "the notes", at: 1, failed: "offline", block, media }
    expect(resendOf(failed)).toEqual({ id: "x", block, media, first: 1 })
  })

  test("the line shows in one place before, during and after the retry", () => {
    const failed: Pending = { key: 1, id: "x", where, text: "ship it", at: 1, failed: "offline", block }
    expect(places([failed])).toEqual({ feed: ["ship it"], fromDoc: [] })
    const again = resendOf(failed)
    const retrying: Pending = { key: 2, where, text: failed.text, at: 2, ...again, id: "x" }
    expect(places([retrying])).toEqual({ feed: [], fromDoc: [block.id] })
    expect(places([{ ...retrying, failed: "offline" }])).toEqual({ feed: ["ship it"], fromDoc: [] })
  })
})

describe("retrying a comment that failed to send (T2680)", () => {
  const image = { name: "board.png", mime: "image/png", data: "iVBORw0KGgo=" }
  const spec = { kind: "room", room: "general" } as Pending["where"]
  const failed: Pending = { key: 3, id: "x", where: spec, text: "the dialog I have in mind", at: 1, failed: "offline", inThread: 150, images: [image] }

  test("it posts once, to the spec's thread, carrying its image", async () => {
    const posts: unknown[] = []
    const seq = await retryUnsent([pending(1, "other"), failed], 3, async (where, text, extras) => {
      posts.push({ where, text, extras })
      return 9
    })
    expect(seq).toBe(9)
    expect(posts).toEqual([{ where: spec, text: "the dialog I have in mind", extras: { id: "x", inThread: 150, images: [image], first: 1 } }])
  })

  test("a retry that fails again is posted once and hands the error back", async () => {
    let posts = 0
    const tried = retryUnsent([failed], 3, async () => {
      posts += 1
      throw new Error("offline")
    })
    await expect(tried).rejects.toThrow("offline")
    expect(posts).toBe(1)
  })

  test("a comment already gone isn't posted", async () => {
    let posts = 0
    await expect(retryUnsent([], 3, async () => ++posts)).rejects.toThrow("that message is gone")
    expect(posts).toBe(0)
  })
})

const image = { name: "board.png", mime: "image/png", data: "iVBORw0KGgo=" }

const textOn = (text: Map<string, string>, isFull: (key: string) => boolean = () => false): TextShelf => ({
  get length() {
    return text.size
  },
  key: (i) => [...text.keys()][i] ?? null,
  getItem: (k) => text.get(k) ?? null,
  setItem: (k, v) => {
    if (isFull(k)) throw new Error("QuotaExceededError")
    text.set(k, v)
  },
  removeItem: (k) => void text.delete(k),
})

const GONE = "kiwi:unsent:gone:"
const NOTE = "kiwi:unsent:note:"
const notesIn = (text: Map<string, string>): object => Object.fromEntries([...text].filter(([k]) => k.startsWith(NOTE)).map(([k, v]) => [k.slice(NOTE.length), JSON.parse(v)]))
const markedElsewhere = (text: Map<string, string>, id: string, mark = "elsewhere") => text.set(GONE + id, JSON.stringify({ id: mark, at: Date.now() }))

function disk() {
  const rows = new Map<string, unknown>()
  const steps: string[] = []
  const state = { refuses: false, unreadable: false, keepsAll: false, full: false }
  const text = new Map<string, string>()
  const notes = textOn(text, () => state.full)
  const shelf: RecordShelf = {
    all: async () => {
      if (state.unreadable) throw new Error("not readable")
      return [...rows]
    },
    put: async (owner, row, box) => {
      steps.push(`put ${row.id}${box ? ` from ${box.key}` : ""}`)
      if (state.refuses) throw new Error("QuotaExceededError")
      rows.set(`${owner}\n${row.id}`, structuredClone(row))
    },
    drop: async (owner, id, box) => {
      steps.push(`drop ${id}${box ? ` and ${box.key}` : ""}`)
      if (state.keepsAll) throw new Error("not now")
      rows.delete(`${owner}\n${id}`)
    },
    tidy: async (owner, row) => void (rowIn(rows.get(`${owner}\n${row.id}`))?.over === row.over && rows.delete(`${owner}\n${row.id}`)),
    clear: async (isOver) => {
      steps.push("clear")
      if (state.keepsAll) throw new Error("not now")
      for (const [key, value] of [...rows]) {
        const place = placeOf(key)
        if (place && isOver(place.owner, rowIn(value)?.at ?? 0)) rows.delete(key)
      }
    },
  }
  const noted = () => notesIn(text)
  return { rows, steps, state, shelf, notes, text, noted, open: () => restoreUnsent(shelf, notes) }
}

const settle = () => new Promise((done) => setTimeout(done, 5))

const texts = (room: string) => unsentIn(seat(room)).map((p) => p.text)

const member = (room: string, pk = "pk", at = 0) => ({ at, identity: { name: "jow", pk }, access: { roomId: room } }) as unknown as Parameters<typeof openUnsent>[0]

describe("a message has one record until it has arrived (T1755, #3603)", () => {
  afterEach(() => restoreUnsent(null))

  test("one write holds its words, where it was going, its reply and its pictures, and takes the pictures out of the box", async () => {
    const { shelf, notes, steps, noted, open } = disk()
    await open()
    const failed: Pending = { ...pending(1, "see the board", "offline"), inThread: 7, replyTo: 9, replyId: "nine", images: [image], box: { key: "k", files: 5 } }
    changeUnsent(seat("room-a"), (list) => [...list, failed])
    expect(JSON.stringify(noted())).toContain("see the board")
    expect(await onRecord(seat("room-a"), failed.id)).toBe(true)
    expect(noted()).toEqual({})
    expect(steps).toEqual(["put p1 from k"])
    await restoreUnsent(shelf, notes)
    expect(unsentIn(seat("room-a"))).toMatchObject([{ ...failed, key: expect.any(Number) }])
  })

  test("one still on its way comes back to be sent again, and once the relay has it nothing is kept", async () => {
    const { rows, open } = disk()
    await open()
    changeUnsent(seat("room-a"), () => [{ ...pending(1, "see the board"), images: [image] }])
    await settle()
    await open()
    expect(unsentIn(seat("room-a"))).toMatchObject([{ id: "p1", images: [image], resend: true }])
    changeUnsent(seat("room-a"), (list) => list.map((p) => ({ ...p, seq: 41 })))
    await settle()
    expect(rows.size).toBe(0)
  })

  test("a new state replaces the record in one write, never a drop and a put", async () => {
    const { steps, open } = disk()
    await open()
    changeUnsent(seat("room-a"), (list) => withRow(list, { ...pending(1, "ship it"), box: { key: "k", files: 5 } }))
    changeUnsent(seat("room-a"), (list) => withRow(list, { ...pending(1, "ship it", "offline"), box: { key: "k", files: 5 } }))
    await settle()
    expect(steps).toEqual(["put p1 from k", "put p1"])
  })

  test("killed before the first write: words alone go out under their id, words with pictures go back to their box", async () => {
    const { rows, open, noted } = disk()
    await open()
    const box = composerKey("killed", where)
    changeUnsent(seat("room-a"), () => [pending(1, "ship it"), { ...pending(2, "see the board"), images: [image], box: { key: box, files: 5 } }])
    const before = JSON.stringify(noted())
    await settle()
    const { open: again, text } = disk()
    text.set("kiwi:unsent:notes", before)
    await again()
    expect(rows.size).toBe(2)
    expect(unsentIn(seat("room-a"))).toMatchObject([{ id: "p1", text: "ship it", resend: true }])
    expect(drafts.get(box)).toBeUndefined()
    await openUnsent(member("room-a", "someone-else"))
    expect(drafts.get(box)).toBeUndefined()
    await openUnsent(member("room-a"))
    expect(drafts.get(box)).toBe("see the board")
    expect(notesIn(text)).not.toContainKey(`${seat("room-a")}\np2`)
    expect(text.has("kiwi:unsent:notes")).toBe(false)
  })

  test("a new draft with the same words stays, whatever goes out", async () => {
    const { open } = disk()
    await open()
    const box = composerKey("same", where)
    changeUnsent(seat("room-a"), () => [{ ...pending(1, "ok"), box: { key: box } }])
    await settle()
    drafts.set(box, "ok")
    await open()
    await openUnsent(member("room-a"))
    expect(texts("room-a")).toEqual(["ok"])
    expect(drafts.get(box)).toBe("ok")
  })

  test("a disk that can't be read once loses nothing, and gives nothing back twice", async () => {
    const { rows, state, open } = disk()
    await open()
    const box = composerKey("unreadable", where)
    changeUnsent(seat("room-a"), () => [{ ...pending(1, "see the board", "offline"), images: [image], box: { key: box, files: 5 } }])
    await settle()
    state.unreadable = true
    await open()
    await openUnsent(member("room-a"))
    expect([rows.size, drafts.get(box)]).toEqual([1, undefined])
    state.unreadable = false
    await open()
    expect(texts("room-a")).toEqual(["see the board"])
  })

  test("pictures that can't be read are never left out by the app itself, only when the person says so", async () => {
    const { rows, open } = disk()
    rows.set(`${seat("room-a")}\nx`, { ...pending(1, "see the board"), id: "x", images: [{ name: "board.png" }] })
    await open()
    await settle()
    const [row] = unsentIn(seat("room-a"))
    expect(row).toMatchObject({ text: "see the board", lostImages: true, failed: expect.any(String) })
    let posts = 0
    await resendDue(seat("room-a"), 1, async () => ++posts)
    expect(posts).toBe(0)
    expect(rows.size).toBe(1)
    expect(await withoutLost(seat("room-a"), "x")).toBe(true)
    expect([...rows.values()]).toEqual([expect.objectContaining({ text: "see the board", byHand: true })])
    expect(JSON.stringify([...rows.values()])).not.toContain("images")
    await open()
    expect(unsentIn(seat("room-a"))).toMatchObject([{ text: "see the board", failed: expect.any(String), byHand: true }])
    await resendDue(seat("room-a"), 1, async () => ++posts)
    expect(posts).toBe(0)
    const sent: SendExtras[] = []
    await retryUnsent([row!], row!.key, async (_where, _text, extras) => sent.push(extras))
    expect(sent[0]?.images).toBeUndefined()
    expect(sent[0]?.id).toBe("x")
  })

  describe("another window has the same messages (#3688)", () => {
    const me = seat("room-a")
    const key = `${me}\np1`
    const shared = async () => {
      const on = disk()
      on.rows.set(key, pending(1, "ship it"))
      await on.open()
      expect(texts("room-a")).toEqual(["ship it"])
      return on
    }
    const fails = (why: string) => changeUnsent(me, (list) => list.map((p) => ({ ...p, failed: why })))
    const sent = () => changeUnsent(me, (list) => list.map((p) => ({ ...p, seq: 7 })))
    const passes = async () => {
      let posts = 0
      await resendDue(me, 1, async () => ++posts)
      return posts
    }

    test("one that another window sent or deleted is let go here too, and no write brings it back, also not one that was waiting", async () => {
      const { rows, text, shelf } = await shared()
      const waits: (() => void)[] = []
      const { put } = shelf
      shelf.put = async (...row) => {
        await new Promise<void>((done) => void waits.push(done))
        return put(...row)
      }
      fails("offline")
      fails("still offline")
      await settle()
      rows.clear()
      markedElsewhere(text, "p1")
      for (const done of waits.splice(0)) done()
      await settle()
      expect(waits).toEqual([])
      expect(texts("room-a")).toEqual([])
      expect(await returnUnsent(me, "p1", "taken back")).toBe("gone")
    })

    test("a mark counts more than a record, also at the next start, which tidies the record and the note away", async () => {
      const { rows, text, open } = await shared()
      markedElsewhere(text, "p1")
      markedElsewhere(text, "p3")
      text.set("kiwi:unsent:notes", JSON.stringify({ [`${me}\np3`]: pending(3, "sent elsewhere") }))
      await open()
      await settle()
      expect(texts("room-a")).toEqual([])
      expect([rows.size, notesIn(text), text.has("kiwi:unsent:notes")]).toEqual([0, {}, false])
    })

    test("one whose record is simply missing stays and is written again", async () => {
      const { rows } = await shared()
      rows.clear()
      fails("offline")
      await settle()
      expect(texts("room-a")).toEqual(["ship it"])
      expect(rows.get(key)).toMatchObject({ text: "ship it", failed: "offline" })
    })

    test("sending looks at the mark at once, however slow the database is", async () => {
      const { text, shelf } = await shared()
      shelf.put = () => new Promise(() => {})
      fails("offline")
      expect(stoppedBy(me, "p1")).toBeNull()
      markedElsewhere(text, "p1")
      expect(stoppedBy(me, "p1")).toBe("that message is gone")
      expect(texts("room-a")).toEqual([])
    })

    test("without a database a message that is only a note leaves a mark too", async () => {
      const text = new Map<string, string>()
      await restoreUnsent(null, textOn(text))
      changeUnsent(me, () => [pending(1, "ship it")])
      sent()
      expect([...text.keys()]).toContain(`${GONE}p1`)
      expect(text.get(`${GONE}p1`)).not.toContain("ship it")
    })

    test("taken back into the box here it can go out again under the same id, and is still there after a restart; a later delete elsewhere counts", async () => {
      const { rows, text, open } = await shared()
      let placed = 0
      expect(await returnUnsent(me, "p1", "taken back", () => void placed++)).toBe("returned")
      await settle()
      expect([placed, rows.size, text.has(`${GONE}p1`)]).toEqual([1, 0, true])
      changeUnsent(me, () => [pending(1, "ship it now")])
      expect(await onRecord(me, "p1")).toBe(true)
      expect(stoppedBy(me, "p1")).toBeNull()
      await open()
      expect(texts("room-a")).toEqual(["ship it now"])
      expect(stoppedBy(me, "p1")).toBeNull()
      markedElsewhere(text, "p1")
      expect(stoppedBy(me, "p1")).toBe("that message is gone")
    })

    test("a start that tidies an old record leaves the one that was written over the mark since", async () => {
      const { rows, text, shelf, open } = await shared()
      const { tidy } = shelf
      markedElsewhere(text, "p1", "first")
      shelf.tidy = async (owner, row) => {
        rows.set(key, { ...pending(1, "ship it now"), over: "first" })
        return tidy(owner, row)
      }
      await open()
      await settle()
      expect(rows.get(key)).toMatchObject({ text: "ship it now" })
    })

    const tries = (text: Map<string, string>) => [...text].filter(([k]) => k.startsWith("kiwi:unsent:out:")).map(([, v]) => JSON.parse(v) as object)

    test("a sign-out that fails takes back its own entry only: what another window deleted meanwhile stays deleted", async () => {
      const { rows, text } = await shared()
      changeUnsent(me, (list) => [...list, pending(2, "mine")])
      await settle()
      const stay = leaveUnsent()
      expect(tries(text)).toMatchObject([{ isTrying: true }])
      markedElsewhere(text, "p1")
      rows.delete(key)
      stay()
      expect(stoppedBy(me, "p1", true)).toBe("that message is gone")
      fails("offline")
      await settle()
      expect(texts("room-a")).toEqual(["mine"])
      expect(rows.has(key)).toBe(false)
      expect(tries(text)).toEqual([])
      expect(text.has(`${GONE}p1`)).toBe(true)
    })

    test("a window that opens while a sign-out is on its way cleans nothing, also not what the first window never saw", async () => {
      const { rows, text, steps, open } = await shared()
      leaveUnsent()
      rows.set(`${me}\np9`, pending(9, "from the second window"))
      steps.length = 0
      await open()
      await settle()
      expect(steps).toEqual([])
      expect(rows.size).toBe(2)
      expect(texts("room-a").toSorted()).toEqual(["from the second window", "ship it"])
      expect([await passes(), stoppedBy(me, "p9")]).toEqual([2, "Couldn't send"])
      for (const k of [...text.keys()]) if (k.startsWith("kiwi:unsent:out:")) text.delete(k)
      expect(stoppedBy(me, "p9")).toBeNull()
    })

    test("while the person signs out in another window nothing of theirs is written or sent here, and nothing is thrown away", async () => {
      const { rows, text } = await shared()
      rows.clear()
      text.set("kiwi:unsent:out:x", JSON.stringify({ id: "x", at: Date.now(), who: "", isTrying: true }))
      fails("offline")
      await settle()
      expect(rows.size).toBe(0)
      expect(stoppedBy(me, "p1")).toBe("Couldn't send")
      expect(await returnUnsent(me, "p1", "taken back")).toBe("kept")
      changeUnsent(me, (list) => [...list, { ...pending(2, "typed since"), at: Date.now() + 5 }])
      expect(stoppedBy(me, "p2")).toBeNull()
      text.delete("kiwi:unsent:out:x")
      expect(stoppedBy(me, "p1")).toBeNull()
      expect(texts("room-a")).toEqual(["ship it", "typed since"])
    })

    test("without a database: a sign-out that fails, and any other write here, leaves what another window noted since", async () => {
      const text = new Map<string, string>()
      const notes = textOn(text)
      await restoreUnsent(null, notes)
      changeUnsent(me, () => [pending(1, "ship it")])
      text.set(`${NOTE}${me}\np9`, JSON.stringify(pending(9, "from the second window")))
      const stay = leaveUnsent()
      fails("offline")
      stay()
      changeUnsent(me, (list) => [...list, pending(2, "one more")])
      await returnUnsent(me, "p2", "taken back")
      await restoreUnsent(null, notes)
      expect(texts("room-a").toSorted()).toEqual(["from the second window", "ship it"])
      expect(unsentIn(me).find((p) => p.id === "p1")).toMatchObject({ failed: "offline" })
    })

    test("a sign-out clears the notes of every window, and a failed one writes only what it had held back", async () => {
      const { rows, text, steps } = await shared()
      changeUnsent(me, (list) => [...list, pending(2, "changed meanwhile")])
      await settle()
      steps.length = 0
      const stay = leaveUnsent()
      changeUnsent(me, (list) => list.map((p) => (p.id === "p2" ? { ...p, failed: "offline" } : p)))
      stay()
      await settle()
      expect(steps).toEqual(["put p2"])
      text.set(`${NOTE}${me}\np9`, JSON.stringify(pending(9, "from the second window")))
      await forgetUnsent()
      await settle()
      expect([rows.size, notesIn(text)]).toEqual([0, {}])
    })

    test("the notes of before, all in one value, are taken over once; what doesn't fit stays there until it is gone", async () => {
      const { text, state, open } = disk()
      const together = () => Object.keys(JSON.parse(text.get("kiwi:unsent:notes") ?? "{}") as object)
      text.set("kiwi:unsent:notes", JSON.stringify({ [key]: pending(1, "ship it"), [`${me}\np2`]: pending(2, "and this") }))
      state.refuses = true
      state.full = true
      await open()
      await settle()
      expect(texts("room-a").toSorted()).toEqual(["and this", "ship it"])
      expect(together()).toHaveLength(2)
      state.full = false
      expect(await returnUnsent(me, "p1", "taken back")).toBe("returned")
      expect(together()).toEqual([`${me}\np2`])
      await open()
      expect(texts("room-a")).toEqual(["and this"])
      expect([text.has("kiwi:unsent:notes"), Object.keys(notesIn(text))]).toEqual([false, [`${me}\np2`]])
    })

    test("the notes of before stay when they can't be read at first, or when an older window writes them meanwhile", async () => {
      const text = new Map<string, string>()
      const x = { [key]: pending(1, "ship it") }
      const y = { ...x, [`${me}\np2`]: pending(2, "from the older window") }
      const working = textOn(text)
      const reads = (nth: (n: number) => string | null) => {
        let n = 0
        return { ...working, getItem: (k: string) => (k === "kiwi:unsent:notes" ? nth(++n) : working.getItem(k)) }
      }
      const now = () => working.getItem("kiwi:unsent:notes")
      text.set("kiwi:unsent:notes", JSON.stringify(x))
      await restoreUnsent(
        null,
        reads((n) => {
          if (n === 1) throw new Error("not readable")
          return now()
        })
      )
      expect(JSON.parse(now() ?? "")).toEqual(x)
      await restoreUnsent(
        null,
        reads((n) => {
          const read = now()
          if (n === 2) text.set("kiwi:unsent:notes", JSON.stringify(y))
          return read
        })
      )
      expect(JSON.parse(now() ?? "")).toEqual(y)
      await restoreUnsent(null, working)
      expect(texts("room-a").toSorted()).toEqual(["from the older window", "ship it"])
      expect(now()).toBeNull()
    })

    test("a message taken out of the notes of before leaves what an older window put there since", async () => {
      const text = new Map<string, string>()
      const state = { full: true }
      const notes = textOn(text, () => state.full)
      const other = `${me}\np2`
      text.set("kiwi:unsent:notes", JSON.stringify({ [key]: pending(1, "ship it") }))
      await restoreUnsent(null, notes)
      state.full = false
      text.set("kiwi:unsent:notes", JSON.stringify({ [key]: pending(1, "ship it"), [other]: pending(2, "from the older window") }))
      expect(await returnUnsent(me, "p1", "taken back")).toBe("returned")
      expect(JSON.parse(text.get("kiwi:unsent:notes") ?? "")).toEqual({ [other]: pending(2, "from the older window") })
      await restoreUnsent(null, notes)
      expect(texts("room-a")).toEqual(["from the older window"])
    })

    test("once the sign-out has happened, the other window lets go of it too, and who joins again writes", async () => {
      const { rows, text } = await shared()
      rows.clear()
      text.set("kiwi:unsent:out:x", JSON.stringify({ id: "x", at: Date.now(), who: me }))
      expect(stoppedBy(me, "p1")).toBe("that message is gone")
      expect(texts("room-a")).toEqual([])
      changeUnsent(me, () => [{ ...pending(2, "joined again"), at: Date.now() + 5 }])
      await settle()
      expect([rows.size, stoppedBy(me, "p2")]).toEqual([1, null])
    })

    test("closed in the middle of a sign-out: signed out means that all is cleared, still signed in means that it all stays", async () => {
      const { rows, text, open } = await shared()
      leaveUnsent()
      await open()
      settleLeaving(false)
      expect(tries(text)).toHaveLength(1)
      const old = JSON.stringify({ id: "x", at: Date.now() - 61_000, who: "", isTrying: true })
      for (const k of [...text.keys()]) if (k.startsWith("kiwi:unsent:out:")) text.delete(k)
      text.set("kiwi:unsent:out:x", old)
      expect(stoppedBy(me, "p1")).toBeNull()
      settleLeaving(false)
      expect([tries(text), rows.size, texts("room-a")]).toEqual([[], 1, ["ship it"]])
      settleLeaving(true)
      await settle()
      expect(rows.size).toBe(1)
      text.set("kiwi:unsent:out:x", old)
      settleLeaving(true)
      await settle()
      expect([rows.size, texts("room-a")]).toEqual([0, []])
      expect(tries(text)).toEqual([expect.not.objectContaining({ isTrying: true })])
    })

    test("a delete whose mark can't be written says that it failed; a sent message stays sent, with one notice", async () => {
      const { rows, state } = await shared()
      changeUnsent(me, (list) => [...list, pending(2, "and this")])
      await settle()
      state.full = true
      expect(await returnUnsent(me, "p1", "taken back")).toBe("kept")
      expect(texts("room-a")).toEqual(["ship it", "and this"])
      const said = spyOn(toasts, "announce").mockImplementation(() => {})
      sent()
      await settle()
      expect(said.mock.calls.map(([words]) => words)).toEqual([expect.stringContaining("The message was sent")])
      said.mockRestore()
      expect(rows.size).toBe(0)
    })

    test("a mark that can't be read, or holds junk, is not no mark: the app sends nothing by itself, the person can", async () => {
      const { rows, text, shelf, open } = await shared()
      expect(await passes()).toBe(1)
      const working = textOn(text)
      const nowhere = { ...working, getItem: (k: string) => (k === `${GONE}p1` ? unreadable() : working.getItem(k)) }
      const unreadable = (): never => {
        throw new Error("not readable")
      }
      rows.set(`${me}\np2`, pending(2, "this one is clear"))
      const holds = async () => {
        expect(unsentIn(me).find((p) => p.id === "p1")).toMatchObject({ text: "ship it", failed: "Couldn't send" })
        expect([await passes(), nextResend(me, 1, (p) => (p.id === "p1" ? 5 : 9))]).toEqual([1, 8])
        expect([stoppedBy(me, "p1", true), stoppedBy(me, "p1")]).toEqual(["Couldn't send", null])
      }
      await restoreUnsent(shelf, nowhere)
      await holds()
      text.set(`${GONE}p1`, "{broken")
      await open()
      await holds()
    })

    test("a database without a text store: no window can be told, so nothing goes by itself and a delete says that it failed", async () => {
      const { shelf } = await shared()
      await restoreUnsent(shelf)
      expect(await passes()).toBe(0)
      expect(await returnUnsent(me, "p1", "taken back")).toBe("kept")
      expect(texts("room-a")).toEqual(["ship it"])
    })

    test("marks go after a week, and one from a clock that was ahead does not stop a person who is back", async () => {
      const { text, open } = await shared()
      text.set(`${GONE}old`, JSON.stringify({ id: "m", at: Date.now() - 8 * 24 * 60 * 60_000 }))
      text.set(`${GONE}new`, JSON.stringify({ id: "m", at: Date.now() - 6 * 24 * 60 * 60_000 }))
      text.set("kiwi:unsent:out:junk", "{broken")
      text.set("kiwi:unsent:out:ahead", JSON.stringify({ id: "ahead", at: Date.now() + 60_000, who: "" }))
      await open()
      expect([...text.keys()].filter((k) => k.startsWith(GONE) || k.startsWith("kiwi:unsent:out:"))).toEqual([`${GONE}new`])
      text.set("kiwi:unsent:out:junk", "{broken")
      expect(await passes()).toBe(1)
      expect(texts("room-a")).toEqual(["ship it"])
    })
  })

  describe("a picture that can't be read once", () => {
    const pictured = () => {
      const rows = new Map<string, unknown>()
      const pictures = new Map<string, unknown>()
      const text = new Map<string, string>()
      const state = { unreadable: true, refuses: false, slow: false }
      const waits: (() => void)[] = []
      const shelf: RecordShelf = {
        all: async () => [...rows].map(([key, row]) => [key, typeof row === "object" && row !== null && "images" in row ? { ...row, images: state.unreadable ? null : pictures.get(key) } : row]),
        put: async (owner, row, _box, signal) => {
          if (state.refuses) throw new Error("QuotaExceededError")
          if (state.slow)
            await new Promise<void>((done, fail) => {
              waits.push(done)
              signal?.addEventListener("abort", () => fail(new Error("called off")))
            })
          const key = `${owner}\n${row.id}`
          rows.set(key, structuredClone(withoutImages(row)))
          if (row.images?.length) pictures.set(key, row.images)
          else if (!row.lostImages) pictures.delete(key)
        },
        drop: async () => {},
        tidy: async () => {},
        clear: async () => {},
      }
      const key = `${seat("room-a")}\np1`
      rows.set(key, { ...pending(1, "see the board"), images: null })
      pictures.set(key, [image])
      const open = async () => {
        await restoreUnsent(shelf, textOn(text))
        await settle()
      }
      const byItself = async () => {
        let posts = 0
        await resendDue(seat("room-a"), 1, async () => ++posts)
        return posts
      }
      return { rows, pictures, state, waits, open, byItself, key }
    }
    const row = () => unsentIn(seat("room-a"))[0]

    test("is written down as only by hand before the choice is there, and no start sends it by itself", async () => {
      const { rows, pictures, state, open, byItself, key } = pictured()
      await open()
      expect(rows.get(key)).toMatchObject({ byHand: true, images: null })
      expect(row()).toMatchObject({ lostImages: true, byHand: true })
      state.slow = true
      void withoutLost(seat("room-a"), "p1")
      await settle()
      expect(row()?.failed).toBeUndefined()
      state.slow = false
      state.unreadable = false
      await open()
      expect(row()).toMatchObject({ text: "see the board", images: [image], byHand: true })
      expect(await byItself()).toBe(0)
      expect(pictures.has(key)).toBe(true)
    })

    test("when that can't be written there is no choice", async () => {
      const { state, open } = pictured()
      state.refuses = true
      await open()
      expect(row()).toMatchObject({ lostImages: true, failed: expect.any(String) })
      expect(row()?.byHand).toBeUndefined()
      expect(await withoutLost(seat("room-a"), "p1")).toBe(false)
      expect(row()).toMatchObject({ lostImages: true })
    })

    test("after a Remove that can't be written either there is still no choice, not while it waits and not afterwards (#3701)", async () => {
      const { state, waits, open } = pictured()
      state.refuses = true
      await open()
      expect(await returnUnsent(seat("room-a"), "p1", "removed")).toBe("kept")
      expect(row()).toMatchObject({ lostImages: true, failed: expect.any(String) })
      expect(row()?.byHand).toBeUndefined()
      state.refuses = false
      state.slow = true
      const gone = returnUnsent(seat("room-a"), "p1", "removed")
      await settle()
      expect(row()).toMatchObject({ lostImages: true })
      expect(row()?.byHand).toBeUndefined()
      state.slow = false
      for (const done of waits.splice(0)) done()
      expect(await gone).toBe("returned")
      expect(row()).toBeUndefined()
    })

    test("a held message that never failed says at once that it failed, also when nothing can be written, and has no choice (#3701)", async () => {
      const { rows, state, open } = pictured()
      rows.clear()
      await open()
      changeUnsent(seat("room-a"), () => [{ ...pending(1, "see the plan"), lostImages: true }])
      await settle()
      expect(rows.size).toBe(1)
      expect(row()?.failed).toBeUndefined()
      state.refuses = true
      const back = returnUnsent(seat("room-a"), "p1", "the upload failed")
      expect(row()).toMatchObject({ lostImages: true, failed: "the upload failed" })
      expect(await back).toBe("kept")
      expect(row()).toMatchObject({ text: "see the plan", lostImages: true, failed: "the upload failed" })
      expect(row()?.byHand).toBeUndefined()
    })

    test("a write that takes too long is called off: it never lands later, and the pictures are still there", async () => {
      const { pictures, state, waits, open, byItself, key } = pictured()
      await open()
      state.slow = true
      jest.useFakeTimers()
      const went = withoutLost(seat("room-a"), "p1")
      for (let i = 0; i < 10; i++) await Promise.resolve()
      jest.advanceTimersByTime(3_000)
      jest.useRealTimers()
      expect(await went).toBe(false)
      expect(row()).toMatchObject({ lostImages: true, byHand: true, failed: expect.any(String) })
      state.slow = false
      for (const done of waits.splice(0)) done()
      await settle()
      expect(pictures.get(key)).toEqual([image])
      state.unreadable = false
      await open()
      expect(row()).toMatchObject({ images: [image], byHand: true })
      expect(await byItself()).toBe(0)
    })
  })

  test("a disk that refuses still has the words in the note, under the same id; with pictures it says that they are not kept", async () => {
    const { state, open } = disk()
    await open()
    state.refuses = true
    changeUnsent(seat("room-a"), () => [pending(1, "ship it")])
    changeUnsent(seat("room-b"), () => [{ ...pending(2, "see the board"), images: [image] }])
    expect(await onRecord(seat("room-a"), "p1")).toBe(true)
    expect(await onRecord(seat("room-b"), "p2")).toBe(false)
    await open()
    expect(unsentIn(seat("room-a"))).toMatchObject([{ id: "p1", text: "ship it" }])
  })

  test("junk on the disk is no message, never a crash", async () => {
    const { rows, open } = disk()
    for (const junk of [null, 7, { key: "1", text: 2 }, { ...pending(4, "x", "offline"), where: { kind: "theirs" } }]) rows.set(`${seat("room-a")}\n${rows.size}`, junk)
    await open()
    expect(texts("room-a")).toEqual([])
  })

  test("without a database the text store keeps the whole message", async () => {
    const { notes } = disk()
    await restoreUnsent(null, notes)
    changeUnsent(seat("room-a"), () => [{ ...pending(1, "see the board", "offline"), images: [image] }, pending(2, "and the notes", "offline")])
    expect(await onRecord(seat("room-a"), "p1")).toBe(true)
    changeUnsent(seat("room-a"), (list) => list.filter((p) => p.key !== 2))
    await restoreUnsent(null, notes)
    expect(unsentIn(seat("room-a"))).toMatchObject([{ text: "see the board", images: [image] }])
  })
})

describe("every way out clears what was waiting (#3603)", () => {
  afterEach(() => restoreUnsent(null))

  test("another member of the same room neither sees nor holds it, and forgetting one leaves the other's", async () => {
    const { rows, open } = disk()
    await open()
    const other = ownerOf("room-a", "pk-other")
    changeUnsent(seat("room-a"), () => [pending(1, "for maya", "offline")])
    expect(unsentIn(other)).toEqual([])
    changeUnsent(other, () => [pending(2, "mine", "offline")])
    forgetUnsent(seat("room-a"))
    await settle()
    await open()
    expect(texts("room-a")).toEqual([])
    expect(unsentIn(other).map((p) => p.text)).toEqual(["mine"])
    forgetUnsent()
    await settle()
    expect(rows.size).toBe(0)
  })

  test("closed before the disk let go: the next start clears it before anything is read", async () => {
    const { rows, state, text, steps, open } = disk()
    await open()
    changeUnsent(seat("room-a"), () => [pending(1, "for maya", "offline")])
    await settle()
    state.refuses = true
    changeUnsent(seat("room-a"), (list) => [...list, { ...pending(2, "see the board"), images: [image], box: { key: "k", files: 5 } }])
    await settle()
    state.keepsAll = true
    await forgetUnsent(seat("room-a"))
    await settle()
    expect(rows.size).toBe(1)
    expect(text.get("kiwi:unsent:exits")).toContain("room-a")

    await open()
    await openUnsent(member("room-a"))
    expect(texts("room-a")).toEqual([])
    expect(text.get("kiwi:unsent:exits")).toContain("room-a")

    state.keepsAll = false
    steps.length = 0
    await open()
    expect(steps).toEqual(["clear"])
    expect([rows.size, text.get("kiwi:unsent:exits"), notesIn(text)]).toEqual([0, "{}", {}])
  })

  test("nothing is cleared before the sign-out has happened, the old store neither; then all of it is", async () => {
    const { rows, text, steps, open } = disk()
    text.set("kiwi:unsent", JSON.stringify({ "room-b": [{ key: 1, where, text: "hidden", at: 1_000, failed: "offline" }] }))
    await open()
    changeUnsent(seat("room-a"), () => [pending(1, "for maya", "offline")])
    await settle()
    const stay = leaveUnsent()
    await forgetUnsent(seat("room-c"))
    stay()
    await settle()
    await open()
    expect(texts("room-a")).toEqual(["for maya"])
    expect(text.get("kiwi:unsent")).toContain("hidden")
    leaveUnsent()
    expect(rows.size).toBe(1)
    await forgetUnsent()
    await settle()
    steps.length = 0
    await open()
    expect([texts("room-a"), rows.size, text.get("kiwi:unsent"), text.get("kiwi:unsent:exits")]).toEqual([[], 0, "{}", "{}"])
  })

  test("when the exit can't be noted, leaving waits until the disk has let go", async () => {
    const { rows, state, open } = disk()
    await open()
    changeUnsent(seat("room-a"), () => [pending(1, "for maya", "offline")])
    await settle()
    state.full = true
    await forgetUnsent(seat("room-a"))
    expect(rows.size).toBe(0)
  })

  test("without a text store there is no exit note either: leaving waits for the disk, and says so when that fails too", async () => {
    const { rows, state, shelf } = disk()
    await restoreUnsent(shelf)
    changeUnsent(seat("room-a"), () => [pending(1, "for maya", "offline")])
    await settle()
    const said = spyOn(toasts, "announce").mockImplementation(() => {})
    state.keepsAll = true
    await forgetUnsent(seat("room-a"))
    expect(said).toHaveBeenCalledTimes(1)
    state.keepsAll = false
    await forgetUnsent(seat("room-a"))
    expect(rows.size).toBe(0)
    expect(said).toHaveBeenCalledTimes(1)
    said.mockRestore()
  })

  test("an app that starts after an interrupted exit finishes it by itself", async () => {
    const text = new Map([
      ["kiwi:unsent:exits", JSON.stringify({ [seat("room-a")]: 50 })],
      ["kiwi:unsent:notes", JSON.stringify({ [`${seat("room-a")}\np1`]: pending(1, "for maya", "offline") })],
    ])
    const was = Object.getOwnPropertyDescriptor(globalThis, "localStorage")
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: textOn(text) })
    const path = `${import.meta.dir}/unsent-exit.ts?started`
    const started = (await import(path)) as typeof import("~/live/unsent-exit")
    expect(await started.exitsFinished).toBe(true)
    expect([text.get("kiwi:unsent:exits"), notesIn(text), text.has("kiwi:unsent:notes")]).toEqual(["{}", {}, false])
    if (was) Object.defineProperty(globalThis, "localStorage", was)
    else Reflect.deleteProperty(globalThis, "localStorage")
  })

  test("old rows are not taken over while a room is still being cleared for somebody else", async () => {
    const { state, text, open } = disk()
    text.set("kiwi:unsent", JSON.stringify({ "room-a": [{ key: 1, where, text: "for maya", at: 1_000, failed: "offline" }] }))
    await open()
    state.keepsAll = true
    await forgetUnsent(seat("room-a"))
    await settle()
    await open()
    await openUnsent(member("room-a", "pk-other"))
    expect(unsentIn(ownerOf("room-a", "pk-other"))).toEqual([])
    state.keepsAll = false
    await open()
    await openUnsent(member("room-a", "pk-other"))
    expect(unsentIn(ownerOf("room-a", "pk-other"))).toEqual([])
    expect(text.get("kiwi:unsent")).toBe("{}")
  })

  test("a row that is only a note stays when the mark can't be written", async () => {
    const { state, open } = disk()
    await open()
    state.refuses = true
    changeUnsent(seat("room-a"), () => [pending(1, "ship it")])
    await settle()
    state.full = true
    const placed: string[] = []
    expect(await returnUnsent(seat("room-a"), "p1", "not sent", () => placed.push("box"))).toBe("kept")
    expect(placed).toEqual([])
    expect(texts("room-a")).toEqual(["ship it"])
  })

  test("a sign-out that fails while the text store is full has everything back", async () => {
    const { rows, state, open } = disk()
    await open()
    changeUnsent(seat("room-a"), () => [pending(1, "for maya", "offline")])
    await settle()
    state.full = true
    const stay = leaveUnsent()
    expect(rows.size).toBe(1)
    stay()
    await settle()
    expect(rows.size).toBe(1)
    expect(texts("room-a")).toEqual(["for maya"])
  })

  test("one that can be kept nowhere leaves its saved draft until it has arrived", async () => {
    const { state, open } = disk()
    await open()
    state.full = true
    state.refuses = true
    const box = composerKey("nowhere", where)
    drafts.set(box, "ship it")
    const saved = new Map<string, string>()
    const lent = spyOn(drafts, "lend").mockImplementation((key) => {
      saved.set(key, drafts.get(key) ?? "")
      return { back: () => true, gone: () => void saved.delete(key) }
    })
    changeUnsent(seat("room-a"), () => [{ ...pending(1, "ship it"), box: { key: box } }])
    await settle()
    expect(saved.get(box)).toBe("ship it")
    changeUnsent(seat("room-a"), (list) => list.map((p) => ({ ...p, seq: 3 })))
    await settle()
    expect(saved.size).toBe(0)
    lent.mockRestore()
  })

  test("back to the box or deleted: marked first, and a mark that fails leaves the row where it is", async () => {
    const { rows, state, steps, open } = disk()
    await open()
    changeUnsent(seat("room-a"), () => [{ ...pending(1, "see the board"), images: [image] }])
    await settle()
    const placed: string[] = []
    state.refuses = true
    expect(await returnUnsent(seat("room-a"), "p1", "too long", () => placed.push("box"))).toBe("kept")
    expect(placed).toEqual([])
    expect(unsentIn(seat("room-a"))).toMatchObject([{ failed: "too long", byHand: true }])
    state.refuses = false
    state.keepsAll = true
    steps.length = 0
    expect(await returnUnsent(seat("room-a"), "p1", "too long", () => placed.push(`box after ${steps.join()}`))).toBe("returned")
    expect(placed).toEqual(["box after put p1"])
    await settle()
    expect(rows.size).toBe(1)
    await open()
    const sent: number[] = []
    await resendDue(seat("room-a"), 1, async (key) => sent.push(key))
    expect(sent).toEqual([])
    expect(unsentIn(seat("room-a"))).toEqual([])
  })

  test("a write still waiting when the member left is refused, and so is a late one; who joins again writes", async () => {
    const { rows, noted, open } = disk()
    await open()
    const owner = seat("room-a")
    changeUnsent(owner, () => [pending(1, "for maya")])
    forgetUnsent(owner)
    await settle()
    changeUnsent(owner, () => [pending(1, "for maya", "offline")])
    await settle()
    expect([rows.size, noted()]).toEqual([0, {}])
    expect(hasLeft(owner, Date.now() - 1_000)).toBe(true)
    expect(hasLeft(owner, Date.now() + 1_000)).toBe(false)
    changeUnsent(owner, () => [{ ...pending(2, "back again"), at: Date.now() + 1_000 }])
    await settle()
    expect(rows.size).toBe(1)
  })

  test("a member forgotten while the disk is still being read stays forgotten", async () => {
    const { open } = disk()
    await open()
    changeUnsent(seat("room-a"), () => [pending(1, "for maya", "offline")])
    await settle()
    const reading = open()
    forgetUnsent(seat("room-a"))
    await reading
    expect(texts("room-a")).toEqual([])
  })
})

describe("rows an older version left (#3603)", () => {
  const row = (key: number, text: string, extra: object = { failed: "offline" }) => ({ key, where, text, at: 1_000 + key, ...extra })
  const before = (held: Map<string, string>, ...rows: object[]) => held.set("kiwi:unsent", JSON.stringify({ "room-a": rows, "room-b": [row(9, "elsewhere")] }))
  afterEach(() => restoreUnsent(null))

  test("show as not sent, are never sent by the app itself, and go out with Retry", async () => {
    const { open, text } = disk()
    const now = Date.now()
    before(text, row(1, "no id"), row(2, "cut short", { id: "a", at: now }))
    await open()
    await openUnsent(member("room-a"))
    expect(unsentIn(seat("room-a"))).toMatchObject([
      { text: "no id", failed: "offline" },
      { text: "cut short", id: "a", failed: expect.any(String) },
    ])
    expect(Object.keys(JSON.parse(text.get("kiwi:unsent") ?? "") as object)).toEqual(["room-b"])
    const sent: string[] = []
    await resendDue(seat("room-a"), now, async (key) => sent.push(String(key)))
    await open()
    await resendDue(seat("room-a"), now, async (key) => sent.push(String(key)))
    expect(sent).toEqual([])
    await retryUnsent(unsentIn(seat("room-a")), unsentIn(seat("room-a"))[1]!.key, async (_where, words) => sent.push(words))
    expect(sent).toEqual(["cut short"])
  })

  test("one that another window sent already goes for good, and leaves the old store (#3688)", async () => {
    const { open, text } = disk()
    before(text, row(1, "sent there", { id: "a", failed: "offline" }), row(2, "still here", { id: "b", failed: "offline" }))
    markedElsewhere(text, "a")
    await open()
    await openUnsent(member("room-a"))
    expect(texts("room-a")).toEqual(["still here"])
    expect(Object.keys(JSON.parse(text.get("kiwi:unsent") ?? "") as object)).toEqual(["room-b"])
  })

  test("from before this member joined are another's: not shown, not deleted, and gone when somebody leaves", async () => {
    const { open, text } = disk()
    before(text, row(1, "for maya"), row(5, "mine"))
    await open()
    await openUnsent(member("room-a", "pk", 1_003))
    await openUnsent(member("room-a", "pk", 1_003))
    expect(texts("room-a")).toEqual(["mine"])
    expect(text.get("kiwi:unsent")).toContain("for maya")
    expect(text.get("kiwi:unsent")).not.toContain("mine")
    await forgetUnsent(seat("room-a"))
    await settle()
    expect(Object.keys(JSON.parse(text.get("kiwi:unsent") ?? "") as object)).toEqual(["room-b"])
  })

  test("get the same id each time, also when the disk refuses them or the app closes in between", async () => {
    const { open, text, state, rows } = disk()
    before(text, row(1, "no id", { failed: "offline", images: [image] }), row(2, "no id"))
    const old = text.get("kiwi:unsent") ?? ""
    state.refuses = true
    await open()
    await openUnsent(member("room-a"))
    const ids = unsentIn(seat("room-a")).map((p) => p.id)
    expect(new Set(ids).size).toBe(2)
    expect(text.get("kiwi:unsent")).toBe(old)
    state.refuses = false
    await open()
    await openUnsent(member("room-a"))
    text.set("kiwi:unsent", old)
    await open()
    await openUnsent(member("room-a"))
    expect(unsentIn(seat("room-a")).map((p) => p.id)).toEqual(ids)
    expect(rows.size).toBe(2)
  })
})

describe("what stays in the list", () => {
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
      changeUnsent(seat(room), (list) => list.filter((p) => p.key !== key))
      return key
    }
    return { sent, retry }
  }
  afterEach(() => restoreUnsent(null))

  test("each recent one is sent once, oldest first; lines on their way are left alone", async () => {
    changeUnsent(seat("r1"), () => [at(1, "first", "offline"), pending(2, "on its way"), at(3, "second", "offline")])
    const { sent, retry } = sends("r1")
    await resendDue(seat("r1"), NOW, retry)
    expect(sent).toEqual([1, 3])
    expect(unsentIn(seat("r1")).map((p) => p.key)).toEqual([2])
  })

  test("an old one, one over today's limit and one that lost its images wait for your Retry", async () => {
    changeUnsent(seat("r2"), () => [
      at(1, "from yesterday", "offline", 2 * 60 * 60_000),
      at(2, "over", "you've sent today's 1,000 messages"),
      { ...at(3, "no picture", "offline"), lostImages: true as const },
      at(4, "fresh", "offline"),
    ])
    const { sent, retry } = sends("r2")
    await resendDue(seat("r2"), NOW, retry)
    expect(sent).toEqual([4])
  })

  test("still offline: it stops at the first failure and the rest wait for the next reconnect", async () => {
    changeUnsent(seat("r3"), () => [at(1, "first", "offline"), at(2, "second", "offline")])
    const { sent, retry } = sends("r3", () => new Error("offline"))
    await resendDue(seat("r3"), NOW, retry)
    expect(sent).toEqual([1])
  })

  test("one deleted while the one before it is being sent is left alone", async () => {
    await restoreUnsent(null)
    changeUnsent(seat("room-a"), () => [pending(1, "one", "offline"), pending(2, "two", "offline")])
    const tried: number[] = []
    await resendDue(seat("room-a"), 1, async (key) => {
      tried.push(key)
      changeUnsent(seat("room-a"), (list) => list.map((p) => (p.key === 2 ? { ...p, byHand: true as const } : p)))
      return 1
    })
    expect(tried).toEqual([1])
  })

  test("a refused one doesn't hold back the next", async () => {
    changeUnsent(seat("r4"), () => [at(1, "too long", "offline"), at(2, "fine", "offline")])
    const { sent, retry } = sends("r4", (key) => (key === 1 ? { _tag: "Rejected", message: "too long" } : null))
    await resendDue(seat("r4"), NOW, retry)
    expect(sent).toEqual([1, 2])
  })

  test("one cut short by a reload is sent again like a failed one, and a landed one is dropped", async () => {
    changeUnsent(seat("r8"), () => [
      { ...pending(1, "cut short"), at: NOW - 1000, id: "a", resend: true as const },
      { ...pending(2, "made it before the reload"), at: NOW - 1000, id: "b", resend: true as const },
    ])
    const { sent, retry } = sends("r8")
    await resendDue(seat("r8"), NOW, retry, new Set(["b"]))
    expect(sent).toEqual([1])
    expect(unsentIn(seat("r8"))).toEqual([])
  })

  test("two reconnects in a row don't send the same message twice", async () => {
    changeUnsent(seat("r5"), () => [at(1, "first", "offline"), at(2, "second", "offline")])
    const { sent, retry } = sends("r5")
    await Promise.all([resendDue(seat("r5"), NOW, retry), resendDue(seat("r5"), NOW, retry)])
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
    ]
    expect(landedOut(list, new Set(["a", "c"])).map((p) => p.key)).toEqual([2, 3])
    expect(landedOut(list, new Set(["z"]))).toBe(list)
  })

  test("a line that landed while it looked failed is forgotten, not sent again", async () => {
    changeUnsent(seat("r7"), () => [
      { ...pending(1, "arrived after all", "offline"), at: Date.now(), id: "a" },
      { ...pending(2, "never left", "offline"), at: Date.now(), id: "b" },
    ])
    const sent: number[] = []
    await resendDue(
      seat("r7"),
      Date.now(),
      async (key) => {
        sent.push(key)
        changeUnsent(seat("r7"), (list) => list.filter((p) => p.key !== key))
        return key
      },
      new Set(["a"])
    )
    expect(sent).toEqual([2])
    expect(unsentIn(seat("r7"))).toEqual([])
    restoreUnsent(null)
  })

  test("a line that keeps failing stops sending itself 50 minutes after its first try, not its last", async () => {
    const NOW = 10 * 60 * 60_000
    changeUnsent(seat("r6"), () => [
      { ...pending(1, "retried a minute ago", "offline"), at: NOW - 60_000, first: NOW - 51 * 60_000 },
      { ...pending(2, "recent", "offline"), at: NOW - 60_000, first: NOW - 49 * 60_000 },
    ])
    const sent: number[] = []
    await resendDue(seat("r6"), NOW, async (key) => {
      sent.push(key)
      changeUnsent(seat("r6"), (list) => list.filter((p) => p.key !== key))
      return key
    })
    expect(sent).toEqual([2])
    restoreUnsent(null)
  })
})
