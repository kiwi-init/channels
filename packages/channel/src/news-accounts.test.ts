import { afterAll, beforeEach, expect, test } from "bun:test";

import type { ChannelView, StoreSnapshot } from "@kiwi/secrets/secrets.ts";

const disk = new Map<string, string>();
const localStorage = { getItem: (k: string) => disk.get(k) ?? null, setItem: (k: string, v: string) => void disk.set(k, v), removeItem: (k: string) => void disk.delete(k) };
const nobody: StoreSnapshot = { relayUrl: "", person: null, channels: [], aside: [], computers: [], phones: [], pending: [], personalities: [] };
let publish: (next: StoreSnapshot) => void = () => {};
let stored: (e: { key: string }) => void = () => {};
const was = (["window", "localStorage"] as const).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: localStorage });
Object.defineProperty(globalThis, "window", {
  configurable: true,
  value: {
    kiwi: { getSnapshot: () => nobody, onStore: (on: typeof publish) => void (publish = on) },
    dispatchEvent: () => true,
    addEventListener: (name: string, on: typeof stored) => void (name === "storage" && (stored = on)),
    localStorage,
  },
});

const { forgetNews, markOf, markSeen, needsNow, rowNews, startMarks } = await import("./news.ts");
const { flushWrites } = await import("./write-behind.ts");
const { readerOf } = await import("./reader.ts");

afterAll(() => {
  for (const [name, had] of was) {
    if (had) Object.defineProperty(globalThis, name, had);
    else Reflect.deleteProperty(globalThis, name);
  }
});

const ROOM = "r";
const [maya, sam, kim] = ["maya", "sam", "kim"].map((pk) => () => readerOf(ROOM, pk)) as [() => ReturnType<typeof readerOf>, () => ReturnType<typeof readerOf>, () => ReturnType<typeof readerOf>];
const seat = (pk: string, at: number): ChannelView => ({ label: pk, pk, code: "c", access: { roomId: ROOM, ownerPk: "o", ownerXpk: "x", epoch: 1 }, at });
const kept = () => {
  flushWrites();
  return JSON.parse(disk.get("mc.news") ?? "{}");
};
const dots = (head: number) => [maya(), sam()].map((reader) => rowNews({ reader, head }, kept(), null).fresh);

function savedBefore(old: object): void {
  flushWrites();
  disk.set("mc.news", JSON.stringify(old));
  stored({ key: "mc.news" });
}

beforeEach(() => {
  publish({ ...nobody, channels: [seat("maya", 1)], aside: [seat("sam", 2)] });
  savedBefore({});
});

test("one account reads the channel: its dot and its count go, the other account's stay", () => {
  for (const reader of [maya(), sam()]) markSeen(reader, 9, 2);
  expect(dots(12)).toEqual([true, true]);
  markSeen(maya(), 12, 0);
  expect(dots(12)).toEqual([false, true]);
  expect([maya(), sam()].map((reader) => needsNow(reader, 0, false))).toEqual([0, 2]);
});

test("after the update both accounts have the dot from before, and the one that reads takes only its own away", () => {
  savedBefore({ [ROOM]: { seen: 9, needs: 2 } });
  expect(dots(12)).toEqual([true, true]);
  startMarks([{ reader: maya(), head: 12 }]);
  expect(kept()).toEqual({ [maya()]: { seen: 9, needs: 2 }, [sam()]: { seen: 9, needs: 2 } });
  markSeen(maya(), 12, 0);
  expect(dots(12)).toEqual([false, true]);
});

test("an account that reads before the old entry is shared out keeps what it read, and the other one still gets the old entry", () => {
  savedBefore({ [ROOM]: { seen: 9, needs: 2 }, other: { seen: 4, needs: 1 } });
  markSeen(maya(), 12, 0);
  expect(dots(12)).toEqual([false, true]);
  startMarks([{ reader: maya(), head: 12 }]);
  expect(kept()).toEqual({ [maya()]: { seen: 12, needs: 0 }, [sam()]: { seen: 9, needs: 2 }, other: { seen: 4, needs: 1 } });
});

test("an account that joins after the update starts with no dot and no count of the others", () => {
  savedBefore({ [ROOM]: { seen: 9, needs: 2 } });
  startMarks([{ reader: maya(), head: 12 }]);
  publish({ ...nobody, channels: [seat("kim", 3)], aside: [seat("maya", 1), seat("sam", 2)] });
  expect(markOf(kept(), kim())).toBeUndefined();
  startMarks([{ reader: kim(), head: 12 }]);
  expect(kept()[kim()]).toEqual({ seen: 12, needs: 0 });
});

test("leaving with one account takes only its entry, and the last one leaves nothing, also when the old entry was never shared out", () => {
  savedBefore({ [ROOM]: { seen: 9, needs: 2 } });
  forgetNews(maya());
  expect(kept()).toEqual({ [sam()]: { seen: 9, needs: 2 } });
  publish({ ...nobody, channels: [seat("sam", 2)] });
  forgetNews(sam());
  expect(kept()).toEqual({});
});
