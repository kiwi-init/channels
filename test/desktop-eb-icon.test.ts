import { expect, test } from "bun:test";
import path from "node:path";

import { iconFile, iconGroup, iconImages } from "../desktop/scripts/eb-icon.ts";

const images = iconImages(path.resolve(import.meta.dirname, "../desktop/build/icons-dark"));

test("the Windows icon file holds every size's picture where its entry says", () => {
  const file = iconFile(images);
  expect([file.readUInt16LE(0), file.readUInt16LE(2), file.readUInt16LE(4)]).toEqual([0, 1, images.length]);
  expect(images.map((m) => m.size)).toEqual([16, 24, 32, 48, 64, 256]);
  for (const [i, { size, png }] of images.entries()) {
    const at = 6 + 16 * i;
    expect([file.readUInt8(at) || 256, file.readUInt8(at + 1) || 256]).toEqual([size, size]);
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([size, size]);
    const from = file.readUInt32LE(at + 12);
    expect(file.subarray(from, from + file.readUInt32LE(at + 8)).equals(png)).toBe(true);
  }
  expect(file.length).toBe(6 + images.reduce((sum, m) => sum + 16 + m.png.length, 0));
});

test("the icon group of an executable names its pictures by number", () => {
  const group = iconGroup(images);
  expect(group.length).toBe(6 + 14 * images.length);
  expect(images.map((_, i) => group.readUInt16LE(6 + 14 * i + 12))).toEqual(images.map((_, i) => i + 1));
  expect(images.map((_, i) => group.readUInt32LE(6 + 14 * i + 8))).toEqual(images.map((m) => m.png.length));
});
