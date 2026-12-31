import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";

import { forgetUnopened, holds, lateIn, noteOpened, notePassed, noteUnopened, settleUnopened, type Stretch } from "./unopened.ts";
import { flushWrites } from "./write-behind.ts";

const disk = new Map<string, string>();
const was = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
beforeAll(() =>
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: { getItem: (k: string) => disk.get(k) ?? null, setItem: (k: string, v: string) => void disk.set(k, v), removeItem: (k: string) => void disk.delete(k) },
  }),
);
afterAll(() => (was ? Object.defineProperty(globalThis, "localStorage", was) : Reflect.deleteProperty(globalThis, "localStorage")));

const room = "unopened-room";
beforeEach(() => forgetUnopened(room));

const run = (count: number, first = 1, step = 1) => Array.from({ length: count }, (_, i) => first + i * step);
const none = () => [];
const pass = (upTo: number, floor = 0, shown: (late: readonly Stretch[]) => readonly number[] = none) => notePassed(room, upTo, floor, "place", shown);

async function restart() {
  await Bun.sleep(1);
  flushWrites();
  const kept = [...disk];
  forgetUnopened(room);
  for (const [k, v] of kept) disk.set(k, v);
}

test("5,000 in many small pieces are one stretch, and all of them are known after a restart, also when nothing was read before it", async () => {
  for (const at of run(50, 0, 100)) {
    for (const seq of run(100, at + 1)) noteUnopened(room, [seq]);
    lateIn(room, "place");
  }
  await restart();
  pass(6_000);
  expect(lateIn(room, "place")).toEqual([[1, 5_000]]);
  await restart();
  expect([1, 2_999, 5_000, 5_001].map((seq) => holds(lateIn(room, "place"), seq))).toEqual([true, true, true, false]);
});

test("between readable ones each is known by itself, and beyond 2,000 stretches the oldest are forgotten", () => {
  noteUnopened(room, run(2_500, 1, 2));
  pass(5_000);
  expect([lateIn(room, "place").length, holds(lateIn(room, "place"), 999), holds(lateIn(room, "place"), 1_001), holds(lateIn(room, "place"), 1_002)]).toEqual([2_000, false, true, false]);
});

test("showing every other one of a long stretch keeps to the same 2,000, before a restart and after it", async () => {
  noteUnopened(room, run(5_000));
  pass(6_000, 0, () => run(2_500, 2, 2));
  const before = lateIn(room, "place");
  await restart();
  expect([before.length, holds(before, 999), holds(before, 1_001)]).toEqual([2_000, false, true]);
  expect(lateIn(room, "place")).toEqual(before);
});

test("one that opens before anything was read past it isn't late, one that opens after it is", () => {
  noteUnopened(room, [5, 6, 7]);
  noteOpened(room, [6]);
  pass(20);
  noteOpened(room, [5]);
  expect(lateIn(room, "place")).toEqual([
    [5, 5],
    [7, 7],
  ]);
});

test("reading up to a number leaves the later ones waiting, and what is shown goes", () => {
  noteUnopened(room, run(10));
  pass(4);
  expect(lateIn(room, "place")).toEqual([[1, 4]]);
  pass(8, 0, () => [2, 3, 8]);
  expect(lateIn(room, "place")).toEqual([
    [1, 1],
    [4, 7],
  ]);
  pass(20);
  expect(lateIn(room, "place")).toEqual([
    [1, 1],
    [4, 7],
    [9, 10],
  ]);
});

test("a reply is late in its thread until the thread is shown, whatever is shown of the room", () => {
  noteUnopened(room, [5]);
  pass(20, 0, () => [5]);
  expect([lateIn(room, "place"), lateIn(room, "thread")]).toEqual([[], [[5, 5]]]);
  notePassed(room, 20, 0, "thread", () => [5]);
  expect(lateIn(room, "thread")).toEqual([]);
});

test("the floor of Mark all as read and a first visit clear everything up to their number", () => {
  noteUnopened(room, run(10));
  pass(8, 5);
  expect(lateIn(room, "place")).toEqual([[6, 8]]);
  settleUnopened(room, 9);
  pass(20);
  expect(lateIn(room, "place")).toEqual([[10, 10]]);
});

test("what a first visit settled doesn't come back from the history on the disk", async () => {
  noteUnopened(room, run(10));
  settleUnopened(room, 8);
  await restart();
  noteUnopened(room, run(10));
  pass(20);
  expect(lateIn(room, "place")).toEqual([[9, 10]]);
});

test("something else on the disk counts as nothing", () => {
  disk.set(`kiwi:unopened:${room}`, JSON.stringify({ waiting: [[3, 1], "x", [1, 2.5]], passed: [[4, 6], null] }));
  expect(lateIn(room, "place")).toEqual([[4, 6]]);
  forgetUnopened(room);
  disk.set(`kiwi:unopened:${room}`, "{");
  expect(lateIn(room, "place")).toEqual([]);
});
