import { expect, test } from "bun:test";

import { readerOf } from "@kiwi/channel/reader.ts";
import { asideKey, markSeenIn, roomsFrom, seenIn, shownKey, shownMark, shownPart } from "./threads";

const stored = new Map<string, string>();
globalThis.localStorage = {
  getItem: (k: string) => stored.get(k) ?? null,
  setItem: (k: string, v: string) => void stored.set(k, v),
  removeItem: (k: string) => void stored.delete(k),
  clear: () => stored.clear(),
  key: () => null,
  length: 0,
} as Storage;

test("the main mark the single feed left is frozen once per channel, kept apart from the marks that get pruned, and later marks don't move it (T1236)", () => {
  markSeenIn(readerOf("rooms-from-a", "pk-jow"), { main: 12 });
  expect(roomsFrom(readerOf("rooms-from-a", "pk-jow"))).toBe(12);
  markSeenIn(readerOf("rooms-from-a", "pk-jow"), { main: 30 });
  expect(roomsFrom(readerOf("rooms-from-a", "pk-jow"))).toBe(12);
  expect(stored.get("mc.rooms-from.rooms-from-a:pk-jow")).toBe("12");
  stored.set("mc.rooms-from.rooms-from-b", "7");
  markSeenIn(readerOf("rooms-from-b", "pk-jow"), { main: 20 });
  expect(roomsFrom(readerOf("rooms-from-b", "pk-jow"))).toBe(7);
  expect(roomsFrom(readerOf("rooms-from-new", "pk-jow"))).toBe(0);
});

test("what's been seen where keeps the newest 500 places, dropping the ones seen longest ago", () => {
  const reader = readerOf("seen-prune-room", "pk-jow");
  markSeenIn(reader, Object.fromEntries(Array.from({ length: 600 }, (_, i) => [`task:${i + 1}`, i + 1])));
  const seen = seenIn(reader);
  expect(Object.keys(seen)).toHaveLength(500);
  expect(seen["task:1"]).toBeUndefined();
  expect(seen["task:100"]).toBeUndefined();
  expect(seen["task:101"]).toBe(101);
  expect(seen["task:600"]).toBe(600);
});

test("#general keeps its mark however many places were read after it", () => {
  const reader = readerOf("seen-general-room", "pk-jow");
  markSeenIn(reader, { main: 1, ...Object.fromEntries(Array.from({ length: 600 }, (_, i) => [`task:${i}`, 10 + i])) });
  expect(seenIn(reader).main).toBe(1);
});

test("reading an old chat of an agent sticks beside 499 newer marks, however often it's opened", () => {
  const reader = readerOf("seen-aside-room", "pk-jow");
  markSeenIn(reader, Object.fromEntries(Array.from({ length: 499 }, (_, i) => [`task:${i}`, 1000 + i])));
  const read = { "dm:jow~win": 20, [asideKey("win")]: 20 };
  markSeenIn(reader, read);
  const seen = seenIn(reader);
  expect(seen).toMatchObject(read);
  markSeenIn(reader, read);
  expect(seenIn(reader)).toBe(seen);
});

test("the part of a chat that was shown fits into one mark, and a later part is always the higher one", () => {
  const seen = (part: { from: number; upTo: number }) => ({ [shownKey("win")]: shownMark(part) });
  expect(shownPart(seen({ from: 20, upTo: 30 }), "win")).toEqual({ from: 20, upTo: 30 });
  expect(shownPart(seen({ from: 30, upTo: 30 }), "win")).toEqual({ from: 30, upTo: 30 });
  expect(shownPart(seen({ from: 20, upTo: 30 }), "owl")).toBeUndefined();
  expect(shownMark({ from: 30, upTo: 31 })).toBeGreaterThan(shownMark({ from: 1, upTo: 30 }));
  expect(shownMark({ from: 20, upTo: 30 })).toBeGreaterThan(shownMark({ from: 25, upTo: 30 }));
  const last = 2 ** 31 - 1;
  expect(Number.isSafeInteger(shownMark({ from: 0, upTo: last }))).toBe(true);
  expect(shownPart(seen({ from: 0, upTo: last }), "win")).toEqual({ from: last - (2 ** 22 - 1), upTo: last });
});
