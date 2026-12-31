import { expect, test } from "bun:test"

import { pictureBox } from "~/chat/picture-box"
import { keepPictureSize, pictureSize, sizeOf } from "~/live/picture-sizes"
import { spotOf } from "~/live/pictures"

test("a picture's size is known once it was read, and only for that picture", () => {
  expect(pictureSize("shot")).toBeUndefined()
  keepPictureSize("shot", { width: 1200, height: 750 })
  expect(pictureSize("shot")).toEqual({ width: 1200, height: 750 })
  expect(pictureSize("another")).toBeUndefined()
})

test("a size that can't be one is not kept", () => {
  expect(sizeOf({ width: 0, height: 750 })).toBeNull()
  expect(sizeOf({ width: 1200, height: -1 })).toBeNull()
  expect(sizeOf({ width: "1200", height: 750 })).toBeNull()
  expect(sizeOf(null)).toBeNull()
  keepPictureSize("broken", { width: 0, height: 0 })
  expect(pictureSize("broken")).toBeUndefined()
})

test("only a waiting picture has a size to keep free", () => {
  const size = { width: 1200, height: 750 }
  expect(spotOf(undefined, "1:0", "a", size)).toEqual({ spot: "1:0", alt: "a", state: "waiting", size })
  expect(spotOf({ state: "loading" }, "1:0", "a", size)).toEqual({ spot: "1:0", alt: "a", state: "waiting", size })
  expect(spotOf({ state: "failed" }, "1:0", "a", size)).toEqual({ spot: "1:0", alt: "a", state: "failed" })
  expect(spotOf({ state: "gone" }, "1:0", "a", size)).toEqual({ spot: "1:0", alt: "a", state: "gone" })
})

test("a box without a known size stays as it is", () => {
  expect(pictureBox({ width: 1200, height: 750 }).style).toEqual({ width: 1200, aspectRatio: "1200 / 750" })
  expect(pictureBox(undefined)).toEqual({ className: "msg-image-spot" })
  expect(pictureBox({ width: 0, height: 0 })).toEqual({ className: "msg-image-spot" })
})
