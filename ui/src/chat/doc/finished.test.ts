import { describe, expect, test } from "bun:test"
import { wordsRaw, wrote } from "~/words"
import { appendToBlock, blocksOf, markBack, markPosted, newBlock, richBlocks, type Block } from "@kiwi/core/doc/blocks.ts"
import { prosemirrorToYDoc } from "y-prosemirror"
import * as Y from "yjs"

import { docFeed, latestLines, setDocFeed, withSaved } from "~/chat/doc/feed-of"
import { forgetChannelFeeds, withDocMedia, withLines, withoutMediaNames } from "~/chat/doc/finished"
import { FRAGMENT, schema } from "~/chat/doc/schema"
import type { Message } from "~/model"

const T = 1_700_000_000_000
const { block, paragraph, mention, bullet_list, list_item, code_block, image } = schema.nodes
const where = { kind: "room", room: "general" } as const

const line = (id: string, author: string, at: number, extra: Partial<Block> = {}): Block => ({ id, kind: "text", author, at, text: `${author} at ${at}`, ...extra })
const msg = (seq: number, at: number): Message => ({ seq, from: "atlas", at, text: wrote(`#${seq}`), where })
const shot = { name: "a.png", mime: "image/png", ref: { id: "img-1", key: "k", size: 3 } }

describe("a posted doc line keeps its formatting (T1463)", () => {
  test("a block reads as markdown: marks, mentions, lists and code; an image makes it a media block", () => {
    const doc = schema.nodes.doc.create(null, [
      block.create({ id: "AAAAAAAAAAAAAAAAAAAAAA", kind: "text", author: "jow", at: T }, [
        paragraph.create(null, [
          schema.text("ping "),
          mention.create({ name: "atlas" }),
          schema.text(" the "),
          schema.text("relay", [schema.marks.strong.create()]),
          schema.text(" and "),
          schema.text("bun test", [schema.marks.code.create()]),
        ]),
        bullet_list.create(null, [list_item.create(null, paragraph.create(null, schema.text("one"))), list_item.create(null, paragraph.create(null, schema.text("two", [schema.marks.em.create()])))]),
        code_block.create(null, schema.text("bun run ui:build")),
      ]),
      block.create({ id: "BBBBBBBBBBBBBBBBBBBBBB", kind: "text", author: "jow", at: T + 1 }, paragraph.create(null, [schema.text("look "), image.create({ name: "shot.png" })])),
    ])
    const rich = richBlocks(prosemirrorToYDoc(doc, FRAGMENT))
    expect(rich.get("AAAAAAAAAAAAAAAAAAAAAA")).toEqual({ id: "AAAAAAAAAAAAAAAAAAAAAA", markdown: "ping @atlas the **relay** and `bun test`\n- one\n- _two_\n```\nbun run ui:build\n```", media: false })
    expect(rich.get("BBBBBBBBBBBBBBBBBBBBBB")?.media).toBe(true)
  })
})

describe("saved lines stand in for a document that has not arrived", () => {
  const saved = ["a", "b", "c"].map((id, i) => ({ id, author: "atlas", at: T + i * 10, text: id }))

  test("they stay beside what the document holds, at their time, and never twice", () => {
    const blocks = [line("b", "atlas", T + 10, { sent: true }), line("own", "jow", T + 5, { sent: true })]
    const own = docFeed(blocks, new Map(), new Set(), T)
    const feed = withSaved(own, saved, new Set(["b", "own"]), new Set(["b", "own"]), new Set(["c"]))
    expect(feed.lines.map((l) => l.id)).toEqual(["a", "own", "b"])
    expect([...feed.hidden].sort()).toEqual(["a", "b", "own"])
  })

  test("a line that has only half arrived shows as it was saved", () => {
    const half = [line("a", "atlas", T, { sent: true, text: "hal" })]
    const feed = withSaved(docFeed(half, new Map(), new Set(), T), saved, new Set(["a"]), new Set(["a"]), new Set(["b", "c"]))
    expect(feed.lines).toEqual(saved.filter((l) => l.id === "a"))
  })

  test("everything arrived but a part can't be read: the document's words win where it knows the line, a saved line it never had stays", () => {
    const now = [line("a", "atlas", T, { sent: true, text: "a, edited elsewhere" })]
    const own = docFeed(now, new Map(), new Set(), T)
    const feed = withSaved(own, saved, new Set(), new Set(["a"]), new Set())
    expect(feed.lines.map((l) => l.text)).toEqual(["a, edited elsewhere", "b", "c"])
  })

  test("a line that was in the document and was taken out stays out", () => {
    const own = docFeed([], new Map(), new Set(), T)
    expect(withSaved(own, saved, new Set(), new Set(["a"]), new Set()).lines.map((l) => l.id)).not.toContain("a")
  })

  test("a chat opened again starts from the lines it showed last: what came since stays, what was deleted since doesn't return", () => {
    const key = "again\nmain"
    expect(latestLines(key)).toBeUndefined()
    const show = (ids: string[]) =>
      setDocFeed(
        key,
        docFeed(
          ids.map((id, i) => line(id, "atlas", T + i, { sent: true })),
          new Map(),
          new Set(),
          T
        )
      )
    show(["a"])
    show(["b"])
    const reopened = withSaved(docFeed([], new Map(), new Set(), T), latestLines(key) ?? saved, new Set(), new Set(), new Set())
    expect(reopened.lines.map((l) => l.id)).toEqual(["b"])
    forgetChannelFeeds("again")
  })

  test("with nothing to add, the document's own lines stay as they are", () => {
    const own = docFeed([], new Map(), new Set(), T)
    expect(withSaved(own, [], new Set(), new Set(), new Set())).toBe(own)
  })
})

describe("finished doc lines with no message sit in the feed at their time (T1354)", () => {
  test("a finished line with no message moves to the feed and leaves the doc, media and all; a draft and a posted line stay", () => {
    const blocks = [
      line("old-sent", "atlas", T + 10, { kind: "agent", sent: true }),
      line("jow-1", "jow", T + 20),
      line("posted", "maya", T + 30, { sent: true }),
      line("media", "maya", T + 40, { sent: true }),
      line("jow-draft", "jow", T + 50),
    ]
    const rich = new Map([["media", { id: "media", markdown: "look [image: a.png]", media: true }]])
    const feed = docFeed(blocks, rich, new Set(["posted"]), T, (id) => ({ imgs: id === "media" ? [shot] : [], files: [] }))
    expect(feed.lines.map((l) => l.id)).toEqual(["old-sent", "jow-1", "media"])
    expect(feed.lines.at(-1)?.media).toEqual({ imgs: [shot], files: [] })
    expect([...feed.hidden].sort()).toEqual(["jow-1", "media", "old-sent"])
    expect([...feed.media.keys()]).toEqual(["media"])
  })

  test("a sent line with an image keeps its place among messages: its media rides on its message, and a draft's media stays in the doc (T3445)", () => {
    const blocks = [line("pic", "jow", T + 10, { sent: true }), line("pic-draft", "jow", T + 30)]
    const rich = new Map([
      ["pic", { id: "pic", markdown: "look [image: a.png]", media: true }],
      ["pic-draft", { id: "pic-draft", markdown: "[image: b.png]", media: true }],
    ])
    const feed = docFeed(blocks, rich, new Set(["pic"]), T, () => ({ imgs: [shot], files: [] }))
    expect(feed.lines).toEqual([])
    expect(feed.hidden.has("pic-draft")).toBe(false)
    expect([...feed.media.keys()]).toEqual(["pic"])
  })

  test("an image-only line with no message still becomes a feed row", () => {
    const rich = new Map([["only", { id: "only", markdown: "", media: true }]])
    const feed = docFeed([line("only", "jow", T + 10, { sent: true, text: "" })], rich, new Set(), T, () => ({ imgs: [shot], files: [] }))
    expect(feed.lines).toEqual([{ id: "only", author: "jow", at: T + 10, text: "", media: { imgs: [shot], files: [] } }])
  })

  test("a finished line older than the oldest loaded message leaves the doc but doesn't come back as a feed row", () => {
    const feed = docFeed([line("ancient", "atlas", T, { sent: true }), line("recent", "atlas", T + 100, { sent: true })], new Map(), new Set(), T + 50)
    expect(feed.lines.map((l) => l.id)).toEqual(["recent"])
    expect(feed.hidden.has("ancient")).toBe(true)
  })

  test("feed rows land between messages by time, and carry no actions", () => {
    const rows = withLines(
      [msg(1, T + 10), msg(2, T + 30)],
      [
        { id: "x", author: "jow", at: T + 20, text: "between" },
        { id: "y", author: "jow", at: T + 40, text: "after" },
      ],
      where
    )
    expect(rows.map((m) => wordsRaw(m.text))).toEqual(["#1", "between", "#2", "after"])
    expect(rows[1]).toMatchObject({ from: "jow", block: "x", fromDoc: true })
    expect(rows[1]!.seq).toBeGreaterThan(1)
    expect(rows[1]!.seq).toBeLessThan(2)
  })

  test("a row drawing its images drops their [image: …] placeholders, and keeps the rest of the text", () => {
    const files = { imgs: [shot], files: [{ name: "r.pdf", mime: "application/pdf", size: 9, pieces: [] }] }
    expect(withoutMediaNames("look [image: a.png]\n[file: r.pdf]\nsee [image: other.png]", files)).toBe("look\n\nsee [image: other.png]")
    expect(withoutMediaNames("[image: a.png]", files)).toBe("")
  })

  test("a feed row from an image line carries the image", () => {
    const rows = withLines([msg(1, T + 10)], [{ id: "x", author: "jow", at: T + 20, text: "look", media: { imgs: [shot], files: [] } }], where)
    expect(rows[1]).toMatchObject({ block: "x", docMedia: { imgs: [shot], files: [] } })
  })

  test("a message that brings its own images, as a CLI --image send does, doesn't draw its block's copies too; its block's files still show", () => {
    const pdf = { name: "r.pdf", mime: "application/pdf", size: 9, pieces: [] }
    const cli: Message = { ...msg(3, T), block: "b", images: [{ spot: "s1", alt: "a.png", state: "waiting" }] }
    expect(withDocMedia(cli, { imgs: [shot], files: [] })).toBe(cli)
    expect(withDocMedia(cli, { imgs: [shot], files: [pdf] }).docMedia).toEqual({ imgs: [], files: [pdf] })
    const pasted: Message = { ...msg(4, T), block: "c" }
    expect(withDocMedia(pasted, { imgs: [shot], files: [] }).docMedia).toEqual({ imgs: [shot], files: [] })
    expect(withDocMedia(pasted, undefined)).toBe(pasted)
  })

  test("a line typed in the app keeps drawing its pictures from its block when its message carries the same ones, so nothing changes as it lands", () => {
    const own = [{ spot: "7:0", alt: "a.png", state: "waiting" as const }]
    const line: Message = { ...msg(7, T), block: "t", images: own }
    const drawn = withDocMedia(line, { imgs: [shot], files: [] }, true)
    expect(drawn.images).toBeUndefined()
    expect(drawn.docMedia).toEqual({ imgs: [shot], files: [] })
    expect(withDocMedia(line, { imgs: [shot], files: [] }, false)).toBe(line)
    expect(withDocMedia(line, undefined, true)).toBe(line)
    const more: Message = { ...msg(8, T), block: "t", images: [...own, { spot: "8:1", alt: "extra.png", state: "waiting" as const }] }
    expect(withDocMedia(more, { imgs: [shot], files: [] }, true)).toBe(more)
  })

  test("a message that brings its own files draws those, with or without its block, and never the block's copies too", () => {
    const pdf = { name: "r.pdf", mime: "application/pdf", size: 9, pieces: [] }
    const other = { name: "old.pdf", mime: "application/pdf", size: 7, pieces: [] }
    const line: Message = { ...msg(5, T), block: "d", files: [pdf] }
    expect(withDocMedia(line, undefined).docMedia).toEqual({ imgs: [], files: [pdf] })
    expect(withDocMedia(line, { imgs: [shot], files: [other] }).docMedia).toEqual({ imgs: [shot], files: [pdf] })
    const plain: Message = { ...msg(6, T), files: [pdf] }
    expect(withDocMedia(plain, undefined).docMedia).toEqual({ imgs: [], files: [pdf] })
  })
})

describe("a line given back to its author stays their draft in the doc (T1678)", () => {
  test("a later empty block or a later draft never finishes it; sending it again does", () => {
    const doc = new Y.Doc()
    const old = newBlock(doc, "text", "jow", "a line from before lines were sent", T)
    const a = newBlock(doc, "text", "jow", "ship it", T + 10)
    markPosted(doc, a.id)
    const b = newBlock(doc, "text", "jow", "", T + 20)
    const feed = () => docFeed(blocksOf(doc), richBlocks(doc), new Set(), T)
    expect([...feed().hidden].sort()).toEqual([old.id, a.id].sort())
    markBack(doc, a.id)
    expect(feed().hidden.has(a.id)).toBe(false)
    expect(feed().lines.map((l) => l.text)).toEqual(["a line from before lines were sent"])
    appendToBlock(doc, b.id, "next line")
    markPosted(doc, b.id)
    newBlock(doc, "text", "jow", "", T + 30)
    expect(feed().hidden.has(a.id)).toBe(false)
    expect(feed().lines.map((l) => l.text)).toEqual(["a line from before lines were sent", "next line"])
    markPosted(doc, a.id)
    expect(feed().lines.map((l) => l.text)).toEqual(["a line from before lines were sent", "ship it", "next line"])
  })

  test("a line from before blocks were marked sent still joins the feed once its author writes on (#1612)", () => {
    const feed = docFeed([line("legacy", "jow", T + 10), line("next", "jow", T + 20)], new Map(), new Set(), T)
    expect(feed.lines.map((l) => l.id)).toEqual(["legacy"])
    expect(feed.hidden.has("legacy")).toBe(true)
  })

  test("an empty line from your other window after the line you're typing never takes it out of your doc (T2106)", () => {
    const typing = [line("draft", "jow", T + 10, { text: "Salve mis" }), line("other-window", "jow", T + 20, { text: "" })]
    const feed = docFeed(typing, new Map(), new Set(), T)
    expect(feed.lines).toEqual([])
    expect(feed.hidden.has("draft")).toBe(false)
    const entered = docFeed([{ ...typing[0]!, sent: true }, typing[1]!], new Map(), new Set(), T)
    expect(entered.hidden.has("draft")).toBe(true)
  })

  test("a line from your other window never finishes the draft you're typing here; your next line here does (T1776)", () => {
    const draft = line("draft", "jow", T + 10, { text: "Salve mis", by: "desk" })
    const there = docFeed([draft, line("phone-line", "jow", T + 20, { text: "from the phone", by: "phone" })], new Map(), new Set(), T)
    expect(there.hidden.has("draft")).toBe(false)
    const here = docFeed([draft, line("next", "jow", T + 20, { text: "next", by: "desk" })], new Map(), new Set(), T)
    expect(here.hidden.has("draft")).toBe(true)
    const old = docFeed([draft, line("old-app", "jow", T + 20, { text: "from an older app" })], new Map(), new Set(), T)
    expect(old.hidden.has("draft")).toBe(true)
  })
})
