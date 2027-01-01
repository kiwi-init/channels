import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"

import { BlockFilesView } from "~/chat/block-files"
import { twinsOf, withDocMedia } from "~/chat/doc/finished"
import { dropUnused, inPlaceOf, type KeptPictures } from "~/chat/kept-pictures"
import type { DocImage, Image, ImageSpot, Message } from "~/model"
import { ActContext, type Act } from "~/nav"
import { wrote } from "~/words"

const inDoc = (id: string, name = "a.png", size = 10): DocImage => ({ name, mime: "image/png", ref: { id, key: "k", size } })
const read = (id: string, bytes = 10): Image => ({ url: `data:image/png;base64,${id}`, width: 30, height: 20, alt: "a.png", id, bytes })
const waiting = (bytes: number, alt = "a.png"): ImageSpot => ({ spot: "7:0", alt, state: "waiting", bytes })
const line = (images: Message["images"]): Message => ({ seq: 7, from: "jow", at: 1, text: wrote("look"), where: { kind: "room", room: "general" }, block: "b", ...(images ? { images } : {}) })

test("a picture of the message and one of the doc belong together by their stored id, else by name and exact bytes when only one fits", () => {
  expect(twinsOf([{ ...waiting(3, "other.png"), id: "x" }], [inDoc("x")])).toEqual(["x"])
  expect(twinsOf([waiting(10)], [inDoc("x")])).toEqual(["x"])
  expect(twinsOf([waiting(10), waiting(10)], [inDoc("x"), inDoc("y")])).toEqual([undefined, undefined])
  expect(twinsOf([waiting(10), waiting(10)], [inDoc("x")])).toEqual([undefined, undefined])
  expect(twinsOf([waiting(10)], [inDoc("x"), inDoc("y")])).toEqual([undefined])
  expect(twinsOf([waiting(11)], [inDoc("x")])).toEqual([undefined])
  expect(twinsOf([waiting(10, "b.png")], [inDoc("x")])).toEqual([undefined])
})

test("a message that takes over points to the doc's picture while its own is on the way, and no longer once it failed or was read", () => {
  const media = { imgs: [inDoc("x")], files: [] }
  expect(withDocMedia(line([waiting(10)]), media).images).toEqual([{ ...waiting(10), twin: "x" }])
  const failed = line([{ spot: "7:0", alt: "a.png", bytes: 10, state: "failed" }])
  expect(withDocMedia(failed, media).images).toEqual(failed.images)
  const here = line([read("own")])
  expect(withDocMedia(here, media)).toBe(here)
})

test("pictures that look alike but stand in another order in the doc are paired by their ids, on both ways", () => {
  const media = { imgs: [inDoc("B"), inDoc("A")], files: [] }
  const spots = [
    { ...waiting(10), id: "A" },
    { ...waiting(10), id: "B" },
  ]
  expect(withDocMedia(line(spots), media).images).toEqual([
    { ...waiting(10), id: "A", twin: "A" },
    { ...waiting(10), id: "B", twin: "B" },
  ])
  expect(withDocMedia(line([read("A"), read("B")]), media, true).docRead).toEqual(
    new Map([
      ["A", read("A")],
      ["B", read("B")],
    ])
  )
  expect(twinsOf([waiting(10), { ...waiting(10), id: "B" }], media.imgs)).toEqual(["A", "B"])
})

test("a new picture in the doc under the same name gets nothing of the one the message had", () => {
  const drawn = withDocMedia(line([read("old")]), { imgs: [inDoc("new", "a.png", 11)], files: [] }, true)
  expect(drawn.docMedia?.imgs.map((i) => i.ref.id)).toEqual(["new"])
  expect(drawn.docRead?.size).toBe(0)
})

test("a line drawn from the doc brings what the message had read, by the doc picture's id", () => {
  const drawn = withDocMedia(line([read("own")]), { imgs: [inDoc("x")], files: [] }, true)
  expect(drawn.docRead).toEqual(new Map([["x", read("own")]]))
  const other = withDocMedia(line([read("own", 11)]), { imgs: [inDoc("x")], files: [] }, true)
  expect(other.docRead).toEqual(new Map())
})

test("a kept picture goes as soon as nothing in the line points to it", () => {
  const kept: KeptPictures = new Map([
    ["x", read("x")],
    ["y", read("y")],
  ])
  dropUnused(kept, { docMedia: { imgs: [inDoc("y")], files: [] } })
  expect([...kept.keys()]).toEqual(["y"])
  dropUnused(kept, { images: [{ ...waiting(10), twin: "y" }] })
  expect([...kept.keys()]).toEqual(["y"])
  dropUnused(kept, { images: [{ spot: "7:0", alt: "a.png", state: "failed" }] })
  expect(kept.size).toBe(0)
})

test("what the message had read stands in only while the doc's picture is on the way, and goes when that read fails", () => {
  expect(inPlaceOf({ state: "loading" }, read("own"))).toEqual(read("own"))
  expect(inPlaceOf({ state: "gone", why: "no longer there" }, read("own"))).toBeUndefined()
  expect(inPlaceOf({ state: "shown", image: read("x") }, read("own"))).toEqual(read("x"))
})

test("another picture under the same name never shows the one before it", () => {
  const html = renderToStaticMarkup(
    <ActContext.Provider value={{} as Act}>
      <BlockFilesView code="c" media={{ imgs: [inDoc("new")], files: [] }} read={new Map([["old", read("old")]])} kept={new Map([["old", read("old")]])} open={() => {}} />
    </ActContext.Provider>
  )
  expect(html).toContain("msg-image-spot")
  expect(html).not.toContain("<img")
})
