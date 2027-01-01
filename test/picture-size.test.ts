import { expect, test } from "bun:test";
import * as Y from "yjs";
import { attachToBlock, mediaOfBlock, newBlock } from "@kiwi/core/doc/blocks.ts";
import { measureImage } from "@kiwi/core/measure-image.ts";
import { pictureSizeOf } from "@kiwi/core/picture-size.ts";

test("both readers say the same of the same files", async () => {
  const files = (await Bun.file(new URL("../rust/kiwi-daemon/vectors/picture_sizes.json", import.meta.url)).json()) as { name: string; data: string; size: [number, number] | null }[];
  expect(files.length).toBeGreaterThan(30);
  for (const { name, data, size } of files) expect([name, measureImage(data)]).toEqual([name, size && { width: size[0], height: size[1] }]);
  expect(measureImage("%%%")).toBeNull();
});

test("a size somebody sent counts only as two whole numbers above zero with a limit", () => {
  expect(pictureSizeOf({ width: 1200, height: 750, more: 1 })).toEqual({ width: 1200, height: 750 });
  for (const [width, height] of [
    [0, 750],
    [1200, -1],
    [1.5, 750],
    ["1200", 750],
    [Infinity, 750],
    [1200, NaN],
    [1200, 65_536],
    [null, 750],
    [1200, undefined],
  ])
    expect(pictureSizeOf({ width, height })).toBeNull();
  expect(pictureSizeOf(null)).toBeNull();
  expect(pictureSizeOf({ width: 1200 })).toBeNull();
});

test("a line in a room's doc keeps its picture's size, and a size that can't be one is left out", () => {
  const doc = new Y.Doc();
  const ref = { id: "ab".repeat(32), key: "k".repeat(43), size: 10 };
  const image = { name: "a.png", mime: "image/png", ref };
  const { id } = newBlock(doc, "text", "jow", "look", 1);
  attachToBlock(doc, id, [{ image: { ...image, width: 1200, height: 750 } }, { image }, { image: { ...image, width: 0, height: 750 } }]);
  expect(mediaOfBlock(doc, id).imgs).toEqual([{ ...image, width: 1200, height: 750 }, image, image]);
});
