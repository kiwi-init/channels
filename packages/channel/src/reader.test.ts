import { afterAll, beforeEach, expect, test } from "bun:test";

import type { ChannelView, StoreSnapshot } from "@kiwi/secrets/secrets.ts";

const disk = new Map<string, string>();
let room = Infinity;
const localStorage = {
  getItem: (k: string) => disk.get(k) ?? null,
  setItem: (k: string, v: string) => {
    if (room-- <= 0) throw new Error("full");
    disk.set(k, v);
  },
  removeItem: (k: string) => void disk.delete(k),
};
const nobody: StoreSnapshot = { relayUrl: "", person: null, channels: [], aside: [], computers: [], phones: [], pending: [], personalities: [] };
let publish: (next: StoreSnapshot) => void = () => {};
const was = (["window", "localStorage"] as const).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: localStorage });
Object.defineProperty(globalThis, "window", {
  configurable: true,
  value: { kiwi: { getSnapshot: () => nobody, onStore: (on: typeof publish) => void (publish = on) }, dispatchEvent: () => true, addEventListener() {}, localStorage },
});
let windows = 0;
const openWindow = async (): Promise<typeof import("./reader.ts")> => import(`./reader.ts?window=${++windows}`);

afterAll(() => {
  for (const [name, had] of was) {
    if (had) Object.defineProperty(globalThis, name, had);
    else Reflect.deleteProperty(globalThis, name);
  }
});

beforeEach(() => {
  disk.clear();
  room = Infinity;
});

const KINDS = ["mc.places-seen.", "mc.places-sent.", "mc.rooms-from.", "kiwi:asides-from:", "kiwi:asides-together:", "kiwi:unopened:"];
const values = KINDS.map((_, i) => String(i));
const none = KINDS.map(() => undefined);
const under = (name: string) => KINDS.map((kind) => disk.get(kind + name));
const oldMarks = () => KINDS.forEach((kind, i) => disk.set(`${kind}r`, String(i)));
const seat = (pk: string, at?: number): ChannelView => ({ label: pk, pk, code: "c", access: { roomId: "r", ownerPk: "o", ownerXpk: "x", epoch: 1 }, ...(at === undefined ? {} : { at }) });
const seats = (channels: ChannelView[], aside: ChannelView[] = []) => publish({ ...nobody, channels, aside });

test("the old marks go to the account that has been in the channel longest, whoever opens it first, also when it is set aside", async () => {
  const { readerOf } = await openWindow();
  seats([seat("sam", 5)], [seat("maya", 1)]);
  oldMarks();
  expect(under(readerOf("r", "sam"))).toEqual(none);
  expect(under("r")).toEqual(values);
  expect(under(readerOf("r", "maya"))).toEqual(values);
  expect([under("r"), under("r:sam")]).toEqual([none, none]);
});

test.each([
  ["equal", 3],
  ["missing", undefined],
])("with %s times every window picks the same account", async (_, at) => {
  seats([seat("sam", at), seat("maya", at)]);
  const [one, two] = [await openWindow(), await openWindow()];
  oldMarks();
  two.readerOf("r", "sam");
  one.readerOf("r", "maya");
  two.readerOf("r", "sam");
  expect([under("r:maya"), under("r:sam"), under("r")]).toEqual([values, none, none]);
});

const three = [seat("maya", 5), seat("sam"), seat("ana", 1)];
test.each([
  ["listed first to last", three],
  ["listed last to first", three.toReversed()],
])("an account without a time is from an app older than the times, so it counts as the oldest (%s)", async (_, order) => {
  seats(order);
  oldMarks();
  const { readerOf } = await openWindow();
  for (const { pk } of order) readerOf("r", pk);
  expect(["maya", "sam", "ana"].map((pk) => under(`r:${pk}`))).toEqual([none, values, none]);
});

test("a move that stopped halfway goes on for the same account, in whichever window and after a restart", async () => {
  seats([seat("maya", 1), seat("sam", 2)]);
  oldMarks();
  room = 3;
  (await openWindow()).readerOf("r", "maya");
  expect(under("r:maya").filter(Boolean)).toHaveLength(3);
  room = Infinity;
  disk.set("mc.places-seen.r:maya", "newer");
  const again = await openWindow();
  again.readerOf("r", "sam");
  expect(under("r:sam")).toEqual(none);
  again.readerOf("r", "maya");
  expect([under("r:maya"), under("r")]).toEqual([["newer", ...values.slice(1)], none]);
});

test("when that account leaves halfway, the rest of the old marks goes with it", async () => {
  const [maya, sam] = [seat("maya", 1), seat("sam", 2)];
  seats([maya, sam]);
  oldMarks();
  room = 3;
  const first = await openWindow();
  first.readerOf("r", "maya");
  first.readerLeaving("r", "maya");
  room = Infinity;
  seats([sam]);
  (await openWindow()).readerOf("r", "sam");
  expect([under("r"), under("r:sam")]).toEqual([none, none]);
});

test("when a later account leaves, the old marks wait for the first one", async () => {
  seats([seat("maya", 1), seat("sam", 2)]);
  oldMarks();
  const here = await openWindow();
  here.readerOf("r", "sam");
  here.readerLeaving("r", "sam");
  expect(under("r")).toEqual(values);
  expect(under(here.readerOf("r", "maya"))).toEqual(values);
});
