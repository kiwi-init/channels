import { afterAll, beforeEach, expect, test } from "bun:test";

const g = globalThis as { window?: unknown };
const was = g.window;
const computer = (machinePk: string) => ({ label: machinePk, os: "linux", machinePk, machineXpk: "x", personPk: "p", at: 1 });
const loaded = { relayUrl: "https://relay.example", person: null, channels: [], computers: [computer("old")], phones: [], pending: [], personalities: [] };
const asked: unknown[] = [];
let push: (s: typeof loaded) => void = () => {};
const kiwi: Record<string, unknown> = {
  getSnapshot: () => loaded,
  onStore: (cb: typeof push) => {
    push = cb;
  },
};
g.window = { kiwi, addEventListener: () => {} };
const { forgetComputer, secrets } = await import("./secrets.ts");

afterAll(() => {
  g.window = was;
});
beforeEach(() => {
  asked.length = 0;
  push(loaded);
});

const names = () => secrets().computers.map((c) => c.machinePk);

test("the page names the one computer to forget, and keeps one that arrives while the app forgets it", async () => {
  kiwi["forgetComputer"] = async (pk: string) => {
    asked.push(pk);
    push({ ...loaded, computers: [computer("old"), computer("new")] });
  };
  await forgetComputer("old");
  expect(asked).toEqual(["old"]);
  expect(names()).toEqual(["new"]);
});

test("an older app, which has no such call, still gets the list without it", async () => {
  delete kiwi["forgetComputer"];
  kiwi["saveComputers"] = async (list: { machinePk: string }[]) => void asked.push(list.map((c) => c.machinePk));
  push({ ...loaded, computers: [computer("old"), computer("new")] });
  await forgetComputer("old");
  expect(asked).toEqual([["new"]]);
  expect(names()).toEqual(["new"]);
});
