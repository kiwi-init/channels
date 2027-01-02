import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";

import { apart, bytesOf, type Pixels, readPng, reduced, SMOOTH_READS, SMOOTH_SHOWS, smoothShows, TASKBAR_READS, taskbarShows, windowsPicture, writePng } from "../desktop/scripts/icon-pixels.ts";

const committed = (size: number): Pixels => readPng(fs.readFileSync(path.resolve(import.meta.dirname, `../desktop/build/icons-windows/${size}x${size}.png`)));

function drawn(size: number, colour: (x: number, y: number) => [number, number, number, number]): Pixels {
  const rgba = new Float64Array(size * size * 4);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const [r, g, b, alpha] = colour(x, y);
      rgba.set([(r * alpha) / 255, (g * alpha) / 255, (b * alpha) / 255, alpha], (y * size + x) * 4);
    }
  return { size, rgba };
}

const lines = drawn(384, (x, y) => {
  const edge = Math.hypot(x - 192, y - 192) < 180 ? 255 : 0;
  const line = (x + 2 * y) % 48 < 6;
  return line ? [255, 255 - (x % 256), y % 256, edge] : [20, 20, 24, edge];
});

test("a picture comes back from its PNG as it went in", () => {
  const picture = drawn(7, (x, y) => [x * 36, y * 36, 200, x === y ? 0 : 255 - x * y]);
  expect([...bytesOf(readPng(writePng(picture)))]).toEqual([...bytesOf(picture)]);
  expect([...bytesOf(readPng(writePng(committed(32))))]).toEqual([...bytesOf(committed(32))]);
});

test("a reduction is the mean of the pixels each new one covers", () => {
  const quarters = drawn(4, (x, y) => [x < 2 ? 200 : 0, y < 2 ? 100 : 0, 0, 255]);
  expect([...bytesOf(reduced(quarters, 2))]).toEqual([200, 100, 0, 255, 0, 100, 0, 255, 200, 0, 0, 255, 0, 0, 0, 255]);
  const ramp = drawn(3, (x) => [x * 90, 0, 0, 255]);
  expect([...bytesOf(reduced(ramp, 1))]).toEqual([90, 0, 0, 255]);
});

test("the taskbar makes three pixels of every four, as measured on Windows", () => {
  const row = [0, 60, 120, 240, 255, 255, 0, 0];
  const shown = taskbarShows(drawn(8, (x) => [row[x]!, 0, 0, 255]));
  expect(shown.size).toBe(6);
  expect([...bytesOf(shown)].filter((_, at) => at % 4 === 0).slice(0, 6)).toEqual([15, 100, 230, 255, 85, 0]);
  const column = taskbarShows(drawn(8, (_, y) => [row[y]!, 0, 0, 255]));
  expect([0, 1, 2, 3, 4, 5].map((y) => bytesOf(column)[y * 6 * 4])).toEqual([15, 100, 230, 255, 85, 0]);
});

test("a size the taskbar reads is made so that what the taskbar shows is the straight reduction", () => {
  for (const size of [32, 48]) {
    const straight = reduced(lines, (size * 3) / 4);
    const plain = apart(taskbarShows(reduced(lines, size)), straight);
    const made = windowsPicture(lines, size);
    expect(apart(taskbarShows(made), straight)).toBeLessThan(plain / 2);
    expect(apart(made, reduced(lines, size))).toBeLessThan(plain * 2);
  }
});

test("a size no taskbar reads is the straight reduction", () => {
  for (const size of [16, 24, 256]) expect(apart(windowsPicture(lines, size), reduced(lines, size))).toBe(0);
});

test("the 64 that Smooth reads stays good in Smooth while the taskbar gets its own", () => {
  const made = windowsPicture(lines, SMOOTH_READS);
  const inSmooth = reduced(lines, SMOOTH_SHOWS);
  expect(smoothShows(made).size).toBe(SMOOTH_SHOWS);
  expect(apart(smoothShows(made), inSmooth)).toBeLessThan(apart(smoothShows(reduced(lines, SMOOTH_READS)), inSmooth) + 1.5);
  expect(apart(taskbarShows(made), reduced(lines, 48))).toBeLessThan(apart(taskbarShows(reduced(lines, SMOOTH_READS)), reduced(lines, 48)) / 2);
});

test("the committed Windows icons show in the taskbar what the original reduces to", () => {
  const original = committed(256);
  for (const size of TASKBAR_READS) {
    const shown = (size * 3) / 4;
    const straight = TASKBAR_READS.includes(shown) ? reduced(original, shown) : committed(shown);
    expect(apart(taskbarShows(committed(size)), straight)).toBeLessThan(2);
  }
  expect(apart(smoothShows(committed(SMOOTH_READS)), reduced(original, SMOOTH_SHOWS))).toBeLessThan(1.5);
});

test("the committed Windows icons that are shown whole stay close to the original", () => {
  const original = committed(256);
  for (const size of [16, 20, 24, 30, 36, 60, 72, 128]) expect(apart(committed(size), reduced(original, size))).toBeLessThan(1);
  for (const size of TASKBAR_READS) expect(apart(committed(size), reduced(original, size))).toBeLessThan(5);
});
