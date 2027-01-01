import { describe, expect, jest, test } from "bun:test"
import * as Y from "yjs"
import { Awareness } from "y-protocols/awareness"
import { blocksOf, mediaOfBlock, newBlock, threadOf, type BlockMedia } from "@kiwi/core/doc/blocks.ts"
import { heldPipe } from "@kiwi/core/doc/held-pipe.ts"
import { DOC_LEVEL, raiseWriterFloor } from "@kiwi/core/doc/level.ts"
import { pipeDoc } from "@kiwi/core/doc/pipe.ts"

import type { DocEvent } from "../../../../desktop/src/bridge.ts"
import { changeBlock } from "~/chat/doc/change-block"
import { takeOutBlock } from "~/chat/doc/give-back"
import { holdDoc, LiveDoc, type OpenDoc, type Poster } from "~/chat/doc/live"
import { putAll, type DocMedia } from "~/chat/doc/media"
import { attached, composerKey, drafts, giveBack } from "~/chat/drafts"
import type { BlockFiles, Upload } from "~/model"
import { letSay, sayerAt } from "~/chat/doc/sayer"

const wait = (ms: number) => new Promise((done) => setTimeout(done, ms))

interface Sent {
  text: string
  th: string
  id: string
  re?: number
  media?: BlockFiles
}

function liveFor(me: string, answer: () => boolean = () => true): { live: LiveDoc; posts: Sent[]; open: () => void } {
  const posts: Sent[] = []
  let on: ((e: DocEvent) => void) | null = null
  const live = new LiveDoc(
    (_th, take) => {
      on = take
      return heldPipe().pipe
    },
    undefined,
    () => {},
    {
      me,
      post: (text, block, reply, media) => {
        posts.push({ text, th: block.th, id: block.id, ...(reply ? { re: reply.re } : {}), ...(media ? { media } : {}) })
        return Promise.resolve(answer())
      },
    }
  )
  return { live, posts, open: () => (on as ((e: DocEvent) => void) | null)?.({ _tag: "Open", th: "th1" }) }
}

function relayOf(host: Y.Doc): OpenDoc {
  const awareness = new Awareness(host)
  return (_th, on) => {
    const { pipe, attach } = heldPipe()
    void Promise.resolve().then(() => {
      on({ _tag: "Open", th: "th1" })
      attach(pipeDoc(host, awareness, on))
    })
    return pipe
  }
}

const poster = (me: string, posts: string[]): Poster => ({
  me,
  post: (text) => {
    posts.push(text)
    return Promise.resolve(true)
  },
})

const lines = (doc: Y.Doc): string[] => blocksOf(doc).map((b) => b.text)

function heldPosts(me: string): { live: LiveDoc; answer: (text: string, went: boolean) => void } {
  const waiting = new Map<string, (went: boolean) => void>()
  const live = new LiveDoc(relayOf(new Y.Doc()), undefined, () => {}, { me, post: (text) => new Promise<boolean>((done) => void waiting.set(text, done)) })
  return { live, answer: (text, went) => waiting.get(text)?.(went) }
}

const BLOB = "a".repeat(64)
const KEY = "k".repeat(43)

const media: DocMedia = {
  putImage: (u) => Promise.resolve({ name: u.name, mime: u.mime, ref: { id: BLOB, key: KEY, size: 4 } }),
  putFile: (u) => Promise.resolve({ name: u.name, mime: u.mime, size: 4, pieces: [{ id: BLOB, key: KEY, size: 4 }] }),
  image: () => Promise.resolve(null),
  file: () => Promise.resolve(null),
}

describe("the composer writes into the thread's doc (T5115)", () => {
  test("a send lands as your block in the doc and posts once, carrying the block", async () => {
    const { live, posts, open } = liveFor("jow")
    expect(live.say("ship it **today**", null, () => {})).toBe(true)
    open()
    const [block] = blocksOf(live.doc)
    expect(block).toMatchObject({ author: "jow", kind: "text", text: "ship it **today**", posted: true })
    expect(posts).toEqual([{ text: "ship it **today**", th: "th1", id: block!.id }])
    live.say("and the notes", { re: 12 }, () => {})
    newBlock(live.doc, "text", "jow", "")
    await wait(0)
    expect(posts.map((p) => p.text)).toEqual(["ship it **today**", "and the notes"])
    expect(posts[1]!.re).toBe(12)
    live.destroy()
  })

  test("lines said before the connection opens go out once each, in order and into this thread, also when it opens again", async () => {
    const { live, posts, open } = liveFor("jow")
    live.say("first", null, () => {})
    live.say("second", { re: 12 }, () => {})
    await wait(0)
    expect(posts).toEqual([])
    open()
    open()
    await wait(0)
    const ids = blocksOf(live.doc).map((b) => b.id)
    expect(posts).toEqual([
      { text: "first", th: "th1", id: ids[0]! },
      { text: "second", th: "th1", id: ids[1]!, re: 12 },
    ])
    live.destroy()
  })

  test("a refused send leaves the doc and comes back as your draft", async () => {
    const { live, posts, open } = liveFor("jow", () => false)
    const back: string[] = []
    live.say("ship it", null, (text) => back.push(text))
    open()
    await wait(0)
    expect(posts).toHaveLength(1)
    expect(blocksOf(live.doc)).toEqual([])
    expect(back).toEqual(["ship it"])
    live.destroy()
  })

  test("two people sending at once both land in the shared doc, each posted once by its own writer", async () => {
    const a = liveFor("jow")
    const b = liveFor("maya")
    a.live.say("first", null, () => {})
    b.live.say("second", null, () => {})
    a.open()
    b.open()
    Y.applyUpdate(b.live.doc, Y.encodeStateAsUpdate(a.live.doc))
    Y.applyUpdate(a.live.doc, Y.encodeStateAsUpdate(b.live.doc))
    await wait(0)
    for (const side of [a, b])
      expect(
        blocksOf(side.live.doc)
          .map((x) => x.text)
          .sort()
      ).toEqual(["first", "second"])
    expect(a.posts.map((p) => p.text)).toEqual(["first"])
    expect(b.posts.map((p) => p.text)).toEqual(["second"])
    a.live.destroy()
    b.live.destroy()
  })

  test("two windows sending into a new thread before either has its doc both reach the relay", async () => {
    const host = new Y.Doc()
    const open = relayOf(host)
    const posts: string[] = []
    const a = new LiveDoc(open, undefined, () => {}, poster("jow", posts))
    const b = new LiveDoc(open, undefined, () => {}, poster("jow", posts))
    a.say("from one", null, () => {})
    b.say("from two", null, () => {})
    await wait(5)
    for (const doc of [host, a.doc, b.doc]) expect(lines(doc).sort()).toEqual(["from one", "from two"])
    a.destroy()
    b.destroy()
  })

  test("a window that joins the doc another window started still gets its sends to the relay", async () => {
    const host = new Y.Doc()
    const open = relayOf(host)
    const posts: string[] = []
    const a = new LiveDoc(open, undefined, () => {}, poster("jow", posts))
    const b = new LiveDoc(open, undefined, () => {}, poster("jow", posts))
    a.say("first", null, () => {})
    await wait(5)
    b.want("th1")
    await wait(5)
    b.say("second", null, () => {})
    a.say("third", null, () => {})
    await wait(5)
    for (const doc of [host, a.doc, b.doc]) expect(lines(doc)).toEqual(["first", "second", "third"])
    expect(posts).toEqual(["first", "second", "third"])
    a.destroy()
    b.destroy()
  })

  test("refusals that land late and out of order never overwrite the draft being typed, and both go to the stash", async () => {
    const key = composerKey("late", { kind: "room", room: "general" })
    const stashed: string[] = []
    const back = (t: string, f: readonly Upload[]) => void giveBack(key, t, f, (_k, text) => stashed.push(text))
    const { live, answer } = heldPosts("jow")
    live.say("A", null, (t) => back(t, []))
    live.say("B", null, (t) => back(t, []))
    await wait(5)
    drafts.set(key, "C, being typed")
    answer("B", false)
    await wait(0)
    answer("A", false)
    await wait(0)
    expect(drafts.get(key)).toBe("C, being typed")
    expect(stashed).toEqual(["B", "A"])
    expect(lines(live.doc)).toEqual([])
    live.destroy()
  })

  test("a refusal comes back into an empty composer, and a later one waits in the stash", async () => {
    const key = composerKey("late", { kind: "room", room: "ops" })
    const stashed: string[] = []
    const back = (t: string, f: readonly Upload[]) => void giveBack(key, t, f, (_k, text) => stashed.push(text))
    const { live, answer } = heldPosts("jow")
    live.say("A", null, (t) => back(t, []))
    live.say("B", null, (t) => back(t, []))
    await wait(5)
    answer("B", false)
    await wait(0)
    answer("A", false)
    await wait(0)
    expect(drafts.get(key)).toBe("B")
    expect(attached.get(key)).toBeUndefined()
    expect(stashed).toEqual(["A"])
    live.destroy()
  })

  test("a PDF sent in a doc thread lands as a file in its block, and the post names it", async () => {
    const { live, posts, open } = liveFor("jow")
    const pdf: Upload = { name: "notes.pdf", mime: "application/pdf", data: "JVBERi0=" }
    const png: Upload = { name: "shot.png", mime: "image/png", data: "iVBORw==" }
    live.say(
      "the notes",
      null,
      () => {},
      () => putAll([pdf, png], media)
    )
    open()
    await wait(5)
    const [block] = blocksOf(live.doc)
    const { files, imgs } = mediaOfBlock(live.doc, block!.id)
    expect(files.map((f) => f.name)).toEqual(["notes.pdf"])
    expect(imgs.map((i) => i.name)).toEqual(["shot.png"])
    expect(posts).toHaveLength(1)
    expect(posts[0]!.text).toContain("the notes")
    expect(posts[0]!.text).toContain("[file: notes.pdf]")
    expect(posts[0]!.id).toBe(block!.id)
    live.destroy()
  })

  test("the post carries the line's picture and file itself, so the message shows them without its block", async () => {
    const { live, posts, open } = liveFor("jow")
    const pdf: Upload = { name: "notes.pdf", mime: "application/pdf", data: "JVBERi0=" }
    const png: Upload = { name: "shot.png", mime: "image/png", data: "iVBORw==" }
    live.say(
      "the notes",
      null,
      () => {},
      () => putAll([pdf, png], media)
    )
    open()
    await wait(5)
    expect(posts[0]!.media).toEqual({
      imgs: [{ name: "shot.png", mime: "image/png", ref: { id: BLOB, key: KEY, size: 4 } }],
      files: [{ name: "notes.pdf", mime: "application/pdf", size: 4, pieces: [{ id: BLOB, key: KEY, size: 4 }] }],
    })
    live.destroy()
  })

  test("the post's words leave out the picture it carries and still name the file, and the block keeps both", async () => {
    const { live, posts, open } = liveFor("jow")
    const pdf: Upload = { name: "notes.pdf", mime: "application/pdf", data: "JVBERi0=" }
    const png: Upload = { name: "shot.png", mime: "image/png", data: "iVBORw==" }
    live.say(
      "the notes",
      null,
      () => {},
      () => putAll([pdf, png], media)
    )
    open()
    await wait(5)
    expect(posts[0]!.text.split("\n").toSorted()).toEqual(["[file: notes.pdf]", "the notes"])
    expect(blocksOf(live.doc)[0]!.text).toContain("[image: shot.png]")
    live.destroy()
  })

  test("a picture sent with no words posts no words", async () => {
    const { live, posts, open } = liveFor("jow")
    const png: Upload = { name: "shot.png", mime: "image/png", data: "iVBORw==" }
    live.say(
      "",
      null,
      () => {},
      () => putAll([png], media)
    )
    await wait(5)
    open()
    await wait(5)
    expect(posts).toHaveLength(1)
    expect(posts[0]!.text).toBe("")
    expect(posts[0]!.media?.imgs.map((i) => i.name)).toEqual(["shot.png"])
    live.destroy()
  })

  test("a line with no picture or file posts without any", async () => {
    const { live, posts, open } = liveFor("jow")
    live.say("just words", null, () => {})
    open()
    await wait(5)
    expect(posts).toHaveLength(1)
    expect(posts[0]!.media).toBeUndefined()
    live.destroy()
  })

  test("a file that doesn't upload takes the line out of the doc and gives it back", async () => {
    const { live, posts, open } = liveFor("jow")
    const back: string[] = []
    live.say(
      "the notes",
      null,
      (t) => back.push(t),
      () => Promise.reject(new Error("no room"))
    )
    open()
    await wait(5)
    expect(blocksOf(live.doc)).toEqual([])
    expect(posts).toEqual([])
    expect(back).toEqual(["the notes"])
    live.destroy()
  })

  test("saving an edit changes the line's block in place: no new block, no new post", async () => {
    const host = new Y.Doc()
    const open = relayOf(host)
    const posts: string[] = []
    const a = new LiveDoc(open, undefined, () => {}, poster("jow", posts))
    a.say("ship it today", null, () => {})
    await wait(5)
    const [block] = blocksOf(host)
    const changed = await changeBlock(
      (_thread, th, on) => open(th, on),
      new Map([["main", "th1"]]),
      { th: "th1", id: block!.id },
      () => "ship it tomorrow",
      { wait: 1_000, linger: 0 }
    )
    await wait(5)
    expect(changed).toBe("done")
    for (const doc of [host, a.doc]) expect(blocksOf(doc).map((b) => [b.id, b.text])).toEqual([[block!.id, "ship it tomorrow"]])
    expect(posts).toEqual(["ship it today"])
    a.destroy()
  })

  test("the composer finds a thread's doc only while it's open and takes lines", () => {
    const key = "kiwi\nT10"
    expect(sayerAt(key)).toBeNull()
    let takes = true
    const off = letSay(
      key,
      () => true,
      () => takes
    )
    expect(sayerAt(key)?.("hi", null, () => {}, [])).toBe(true)
    takes = false
    expect(sayerAt(key)).toBeNull()
    takes = true
    expect(sayerAt(key)).not.toBeNull()
    off()
    expect(sayerAt(key)).toBeNull()
  })

  test("a doc closing in one view leaves the same thread open in another its composer", () => {
    const key = "kiwi\nT11"
    const first = letSay(
      key,
      () => true,
      () => true
    )
    const second = letSay(
      key,
      () => false,
      () => true
    )
    first()
    expect(sayerAt(key)?.("hi", null, () => {}, [])).toBe(false)
    second()
    expect(sayerAt(key)).toBeNull()
  })

  test("lines said into a new thread whose doc the relay won't open come back, one still uploading too, and later sends skip the doc", async () => {
    let on: ((e: DocEvent) => void) | null = null
    let uploaded: (m: readonly BlockMedia[]) => void = () => {}
    const posts: string[] = []
    const back: string[] = []
    const live = new LiveDoc(
      (_th, take) => {
        on = take
        return heldPipe().pipe
      },
      undefined,
      () => {},
      poster("jow", posts),
      () => Promise.resolve(null)
    )
    live.say("first", null, (t) => back.push(t))
    live.say(
      "uploading",
      null,
      (t) => back.push(t),
      () => new Promise<readonly BlockMedia[]>((done) => (uploaded = done))
    )
    await wait(5)
    ;(on as ((e: DocEvent) => void) | null)?.({ _tag: "Failed", error: { kind: "relay", status: 403, message: "read-only", tag: "ReadOnly" } })
    await wait(5)
    expect(back).toEqual(["first"])
    uploaded([])
    await wait(5)
    expect(back).toEqual(["first", "uploading"])
    expect(blocksOf(live.doc)).toEqual([])
    expect(posts).toEqual([])
    expect(live.say("third", null, (t) => back.push(t))).toBe(false)
    live.destroy()
  })

  test("a line said before its new doc opens is kept for a reload until it posts, or until it comes back", async () => {
    const take: ((e: DocEvent) => void)[] = []
    const held: string[] = []
    const posts: string[] = []
    const back: string[] = []
    const live = new LiveDoc(
      (_th, on) => {
        take.push(on)
        return heldPipe().pipe
      },
      undefined,
      () => {},
      {
        me: "jow",
        post: (text, _block, _reply, _media, more) => {
          if (more?.held === "h1") held.splice(held.indexOf(text), 1)
          posts.push(text)
          return Promise.resolve(true)
        },
        waits: (text) => {
          held.push(text)
          return { id: "h1", giveBack: async (_why, place) => (place(), void held.splice(held.indexOf(text), 1)) }
        },
      }
    )
    live.say("first in a new room", null, (t) => back.push(t))
    await wait(5)
    expect([held, posts]).toEqual([["first in a new room"], []])
    take.at(-1)?.({ _tag: "Open", th: "th1" })
    expect([held, posts]).toEqual([[], ["first in a new room"]])
    live.destroy()

    const shut = new LiveDoc(
      (_th, on) => {
        take.push(on)
        return heldPipe().pipe
      },
      undefined,
      () => {},
      { me: "jow", post: () => Promise.resolve(true), waits: (text) => (held.push(text), { id: "h2", giveBack: async (_why, place) => (place(), void held.splice(held.indexOf(text), 1)) }) }
    )
    shut.say("into a doc that won't open", null, (t) => back.push(t))
    await wait(5)
    expect(held).toEqual(["into a doc that won't open"])
    take.at(-1)?.({ _tag: "Failed", error: { kind: "relay", status: 403, message: "read-only", tag: "ReadOnly" } })
    expect([held, back]).toEqual([[], ["into a doc that won't open"]])
    shut.destroy()
  })

  test("a doc a newer app writes takes no line from this one", async () => {
    const { live, posts, open } = liveFor("jow")
    raiseWriterFloor(live.doc, DOC_LEVEL + 1)
    let uploads = 0
    const upload = () => (uploads++, Promise.resolve([]))
    expect([live.say("from an older app", null, () => {}, upload), uploads]).toEqual([false, 0])
    open()
    await wait(0)
    expect(blocksOf(live.doc)).toEqual([])
    expect(posts).toEqual([])
    live.destroy()
  })
})

describe("a line whose files are still uploading (#3603)", () => {
  const board: Upload = { name: "board.png", mime: "image/png", data: "iVBORw==" }
  const watched = () => {
    const steps: string[] = []
    const kept = { here: true, takes: true }
    const live = new LiveDoc(relayOf(new Y.Doc()), undefined, () => {}, {
      me: "jow",
      post: (_text, _block, _reply, imgs, more) => {
        steps.push(`sent ${imgs?.imgs.length} picture as ${more?.held} from ${more?.box?.key}`)
        return Promise.resolve(kept.takes)
      },
      waits: (text, _block, reply, _imgs, more) => {
        steps.push(`kept ${text} re ${reply?.re} with ${more?.uploads?.map((u) => u.name).join()}`)
        return {
          id: "h1",
          giveBack: async (_why, place) => {
            if (!kept.here) return
            place()
            steps.push("let go")
          },
        }
      },
    })
    return { live, steps, kept }
  }

  test("is kept at once, and the send takes over the same record", async () => {
    const { live, steps } = watched()
    const upload = Promise.withResolvers<readonly BlockMedia[]>()
    await wait(0)
    live.say(
      "see the board",
      { re: 7 },
      () => {},
      () => upload.promise,
      { uploads: [board], box: { key: "k" } }
    )
    await wait(5)
    expect(steps).toEqual(["kept see the board re 7 with board.png"])
    upload.resolve([{ image: await media.putImage(board) }])
    await wait(5)
    expect(steps).toEqual(["kept see the board re 7 with board.png", "sent 1 picture as h1 from k"])
    live.destroy()
  })

  test("goes back to the box before its record goes, when the upload fails", async () => {
    const { live, steps } = watched()
    await wait(0)
    live.say(
      "see the board",
      null,
      () => steps.push("back in the box"),
      () => Promise.reject(new Error("offline")),
      { uploads: [board] }
    )
    await wait(5)
    expect(steps).toEqual(["kept see the board re undefined with board.png", "back in the box", "let go"])
    live.destroy()
  })

  test("a send that is refused, or a doc that closes while it uploads, gives it back and lets its record go", async () => {
    for (const how of ["refused", "closed"] as const) {
      let on: ((e: DocEvent) => void) | null = null
      const steps: string[] = []
      const live = new LiveDoc(
        (_th, take) => {
          on = take
          return heldPipe().pipe
        },
        undefined,
        () => {},
        { me: "jow", post: () => Promise.resolve(false), waits: () => ({ id: "h1", giveBack: async (_why, place) => (place(), void steps.push("let go")) }) }
      )
      const upload = Promise.withResolvers<readonly BlockMedia[]>()
      live.say(
        "see the board",
        null,
        () => steps.push("back in the box"),
        () => upload.promise,
        { uploads: [board] }
      )
      const tell = on as ((e: DocEvent) => void) | null
      tell?.(how === "refused" ? { _tag: "Open", th: "th1" } : { _tag: "Failed", error: { kind: "gone", why: "closed" } as never })
      upload.resolve([{ image: await media.putImage(board) }])
      await wait(5)
      expect(steps).toEqual(["back in the box", "let go"])
      live.destroy()
    }
  })

  test("one whose record was taken away meanwhile never comes back to the box", async () => {
    const { live, steps, kept } = watched()
    await wait(0)
    const upload = Promise.withResolvers<readonly BlockMedia[]>()
    live.say(
      "see the board",
      null,
      () => steps.push("back in the box"),
      () => upload.promise,
      { uploads: [board] }
    )
    kept.here = false
    upload.reject(new Error("offline"))
    await wait(5)
    expect(steps).not.toContain("back in the box")
    live.destroy()
  })
})

describe("a file for a line that answers a message still on its way", () => {
  const file: Upload = { name: "a.pdf", mime: "application/pdf", data: "AAAA" } as unknown as Upload

  function answering() {
    const { live, posts, open } = liveFor("jow")
    const uploads: string[] = []
    const back: string[] = []
    const lands: { resolve: (seq: number | undefined) => void; reject: (e: Error) => void }[] = []
    const target = () => new Promise<number | undefined>((resolve, reject) => void lands.push({ resolve, reject }))
    const put = async () => {
      uploads.push(file.name)
      return putAll([file], media)
    }
    live.say("here it is", { re: -3, quote: "the file?" }, (text) => back.push(text), put, { uploads: [file], target })
    open()
    return { live, posts, uploads, back, lands }
  }

  test("goes up only when that message has landed, and the line answers it", async () => {
    const { live, posts, uploads, lands } = answering()
    await wait(5)
    expect([uploads, posts]).toEqual([[], []])
    lands[0]!.resolve(40)
    await wait(5)
    expect(uploads).toEqual(["a.pdf"])
    expect(posts).toMatchObject([{ re: 40, media: { files: [{ name: "a.pdf" }] } }])
    live.destroy()
  })

  test("goes without a target and with the quoted words when that message never lands", async () => {
    const { live, posts, uploads, lands } = answering()
    lands[0]!.resolve(undefined)
    await wait(5)
    expect(uploads).toEqual(["a.pdf"])
    expect(posts).toHaveLength(1)
    expect(posts[0]!.re).toBeUndefined()
    expect(posts[0]!.text).toContain("> the file?")
    expect(posts[0]!.text).toContain("here it is")
    live.destroy()
  })

  test("stays here, and the line comes back, when that message landed somewhere else", async () => {
    const { live, posts, uploads, back, lands } = answering()
    lands[0]!.reject(new Error("elsewhere"))
    await wait(5)
    expect([uploads, posts, back]).toEqual([[], [], ["here it is"]])
    expect(blocksOf(live.doc)).toEqual([])
    live.destroy()
  })
})

describe("only what the message box sends goes out", () => {
  const draftFromAnOldApp = (doc: Y.Doc): string => {
    const old = new Y.Doc()
    const { id } = newBlock(old, "text", "jow", "half a thought")
    const line = threadOf(old).get(0)
    if (!(line instanceof Y.XmlElement)) throw new Error("no line")
    line.setAttribute("re", "12")
    line.setAttribute("quote", "ship it friday")
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(old))
    return id
  }
  const cancelQuote = (doc: Y.Doc): void => {
    const line = threadOf(doc).get(0)
    if (!(line instanceof Y.XmlElement)) throw new Error("no line")
    line.removeAttribute("re")
    line.removeAttribute("quote")
  }

  test("a line an old app left unsent never goes out unasked with your next message, also when you cancelled its quote here", async () => {
    const { live, posts, open } = liveFor("jow")
    const draft = draftFromAnOldApp(live.doc)
    open()
    cancelQuote(live.doc)
    live.say("my message", null, () => {})
    live.say("and one more", null, () => {})
    await wait(0)
    expect(posts.map((p) => p.text)).toEqual(["my message", "and one more"])
    const kept = blocksOf(live.doc).find((b) => b.id === draft)
    expect([kept?.text, kept?.posted, kept?.sent]).toEqual(["half a thought", undefined, undefined])
    live.destroy()
  })

  test("a message refused while an old draft lies in the document comes back into the box alone, and the draft stays as it is", async () => {
    const { live, posts, open } = liveFor("jow", () => false)
    const draft = draftFromAnOldApp(live.doc)
    const before = blocksOf(live.doc)
    const back: string[] = []
    open()
    live.say("my message", null, (text) => back.push(text))
    await wait(0)
    expect(posts.map((p) => p.text)).toEqual(["my message"])
    expect(back).toEqual(["my message"])
    expect(before.map((b) => b.id)).toEqual([draft])
    expect(blocksOf(live.doc)).toEqual(before)
    live.destroy()
  })

  test("a line taken out leaves the document, and nothing is taken out of a closed one", () => {
    const { live } = liveFor("jow")
    live.say("first", null, () => {})
    live.say("second", null, () => {})
    const [first, second] = blocksOf(live.doc)
    takeOutBlock(second!.id)
    expect(lines(live.doc)).toEqual(["first"])
    const { doc } = live
    live.destroy()
    takeOutBlock(first!.id)
    expect(lines(doc)).toEqual(["first"])
  })

  test("the thread closes before a picture is up: the document stays open, and the line goes out with its picture", async () => {
    const posts: [string, number | undefined][] = []
    const upload = Promise.withResolvers<readonly BlockMedia[]>()
    const held = holdDoc(
      "closed-mid-upload",
      () => new LiveDoc(relayOf(new Y.Doc()), undefined, () => {}, { me: "jow", post: (text, _block, _reply, files) => (posts.push([text, files?.imgs.length]), Promise.resolve(true)) })
    )
    let isClosed = false
    held.live.doc.on("destroy", () => void (isClosed = true))
    held.live.say(
      "look at this",
      null,
      () => {},
      () => upload.promise
    )
    await wait(0)
    jest.useFakeTimers()
    try {
      held.release()
      jest.advanceTimersByTime(5 * 60_000)
      expect([isClosed, posts.length]).toEqual([false, 0])
      upload.resolve([{ image: await media.putImage({ name: "board.png", mime: "image/png", data: "iVBORw==" }) }])
      for (let i = 0; i < 10; i++) await Promise.resolve()
      expect(posts).toEqual([["look at this", 1]])
      jest.advanceTimersByTime(60_000)
      expect(isClosed).toBe(true)
    } finally {
      jest.useRealTimers()
    }
  })
})
