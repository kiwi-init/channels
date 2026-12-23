import { afterAll, expect, test } from "bun:test";

import type { ChannelOps } from "../../../desktop/src/bridge.ts";
import type { StoredMember } from "./store.ts";

const CODE = "mc2-late-title";
const access = { roomId: "room-1", ownerPk: "pk-owner" } as StoredMember["access"];
const saved: { name?: string }[][] = [];
const was = Object.getOwnPropertyDescriptor(globalThis, "window");
const kiwi = {
  getSnapshot: () => ({ channels: [{ label: "me", idName: "me", pk: "pk-me", code: CODE, access, at: 0, name: "Now" }] }),
  onStore: () => {},
  saveChannels: (list: { name?: string }[]) => {
    saved.push(list);
    return Promise.resolve();
  },
};
Object.defineProperty(globalThis, "window", { value: Object.assign(new EventTarget(), { kiwi }), configurable: true });
const { ChannelLink } = await import("./channel-ops.ts");
const { ChannelStore } = await import("./channel-store.ts");
const { loadMember } = await import("./store.ts");

afterAll(() => {
  if (was) Object.defineProperty(globalThis, "window", was);
  else Reflect.deleteProperty(globalThis, "window");
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function opened() {
  const titles: ((name: string) => void)[] = [];
  const ops = {
    call: (_code: string, op: string) => (op === "title" ? new Promise<string>((ok) => titles.push(ok)) : new Promise(() => {})),
  } as unknown as ChannelOps;
  const member = loadMember(CODE);
  if (!member) throw new Error("the channel isn't there to rename");
  const link = new ChannelLink(CODE, "room-1", "pk-me", "pk-owner", ops);
  const store = new ChannelStore(member, null, { link, lend: () => ({ emit: () => {}, release: () => {} }) });
  return { store, titles, close: store.open() };
}

test("a title read renames the channel while it is open, and not once it closed or opened again", async () => {
  const first = opened();
  first.titles[0]!("New");
  await sleep(1);
  expect(saved.map((list) => list[0]?.name)).toEqual(["New"]);
  first.close();

  const second = opened();
  second.close();
  const again = second.store.open();
  second.titles[0]!("Before");
  await sleep(1);
  expect(saved).toHaveLength(1);
  second.titles[1]!("After");
  await sleep(1);
  expect(saved.map((list) => list[0]?.name)).toEqual(["New", "After"]);
  again();
});
