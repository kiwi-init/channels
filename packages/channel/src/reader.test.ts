import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";

import { readerLeaving, readerOf } from "./reader.ts";

const disk = new Map<string, string>();
let isFull = false;
const was = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
beforeAll(() =>
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => disk.get(k) ?? null,
      setItem: (k: string, v: string) => {
        if (isFull) throw new Error("full");
        disk.set(k, v);
      },
      removeItem: (k: string) => void disk.delete(k),
    },
  }),
);
afterAll(() => (was ? Object.defineProperty(globalThis, "localStorage", was) : Reflect.deleteProperty(globalThis, "localStorage")));
beforeEach(() => {
  disk.clear();
  isFull = false;
});

const KINDS = ["mc.places-seen.", "mc.places-sent.", "mc.rooms-from.", "kiwi:asides-from:", "kiwi:asides-together:", "kiwi:unopened:"];
const oldMarks = (room: string) => KINDS.forEach((kind, i) => disk.set(kind + room, String(i)));

test("what was kept for the channel goes to the account that opens it first, and the next one starts with nothing", () => {
  oldMarks("first");
  oldMarks("other");
  const maya = readerOf("first", "pk-maya");
  const sam = readerOf("first", "pk-sam");
  expect(maya).not.toBe(sam);
  expect(KINDS.map((kind) => disk.get(kind + maya))).toEqual(KINDS.map((_, i) => String(i)));
  expect(KINDS.flatMap((kind) => [disk.get(kind + sam), disk.get(`${kind}first`)])).toEqual(KINDS.flatMap(() => [undefined, undefined]));
  expect(KINDS.map((kind) => disk.get(`${kind}other`))).toEqual(KINDS.map((_, i) => String(i)));
});

test("a full disk moves nothing and loses nothing", () => {
  oldMarks("full");
  isFull = true;
  readerOf("full", "pk-maya");
  expect(KINDS.map((kind) => disk.get(`${kind}full`))).toEqual(KINDS.map((_, i) => String(i)));
});

test("leaving takes the old marks away only with the last account of the channel", () => {
  oldMarks("left");
  readerLeaving("left", "pk-maya", false);
  expect(disk.size).toBe(KINDS.length);
  readerLeaving("left", "pk-sam", true);
  expect(disk.size).toBe(0);
});
