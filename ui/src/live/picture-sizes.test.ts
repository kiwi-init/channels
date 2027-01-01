import { expect, test } from "bun:test"

import { onScreen, pictureBox, TALLEST, THINNEST } from "~/chat/picture-box"
import { keepPictureSize, pictureSize } from "~/live/picture-sizes"
import { spotOf } from "~/live/pictures"

test("a picture's size is known once it was read, and only for that picture", () => {
  expect(pictureSize("shot")).toBeUndefined()
  keepPictureSize("shot", { width: 1200, height: 750 })
  expect(pictureSize("shot")).toEqual({ width: 1200, height: 750 })
  expect(pictureSize("another")).toBeUndefined()
})

test("a size that can't be one is not kept", () => {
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

test("a size that came with the picture counts until the picture was read, and never when it can't be one", () => {
  expect(pictureSize("new", { width: 400, height: 300 })).toEqual({ width: 400, height: 300 })
  expect(pictureSize("new", { width: 400, height: 0 })).toBeUndefined()
  expect(pictureSize("new", { width: 400, height: 1e9 })).toBeUndefined()
  keepPictureSize("new", { width: 1200, height: 750 })
  expect(pictureSize("new", { width: 400, height: 300 })).toEqual({ width: 1200, height: 750 })
})

const drawn = (width: number, height: number): [number, number] => {
  const box = onScreen({ width, height })
  const [w = 1, h = 1] = String(box.aspectRatio).split("/").map(Number)
  const wide = Math.min(Number(box.width), 360)
  return [wide, wide / (w / h)]
}

test("a picture is never taller on screen than the limit nor too thin to see, waiting or read", () => {
  for (const [width, height] of [
    [100, 65_535],
    [1, 65_535],
    [1080, 12_000],
    [65_535, 1],
    [65_535, 100],
  ] as const) {
    const [wide, high] = drawn(width, height)
    expect(high).toBeLessThanOrEqual(TALLEST + 0.001)
    expect(Math.min(wide, high)).toBeGreaterThanOrEqual(THINNEST - 0.001)
    expect(pictureBox({ width, height }).style).toEqual(onScreen({ width, height }))
  }
  expect(drawn(1080, 12_000)[0]).toBeCloseTo(144)
  expect(drawn(48, 32)).toEqual([48, 32])
  expect(onScreen({ width: 1170, height: 2532 }).width).toBeGreaterThan(360)
})
