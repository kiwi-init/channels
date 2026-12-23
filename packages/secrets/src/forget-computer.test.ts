import { afterAll, beforeEach, expect, test } from "bun:test";

const g = globalThis as { window?: unknown };
const was = g.window;
const computer = (machinePk: string) => ({ label: machinePk, os: "linux", machinePk, machineXpk: "x", personPk: "p", at: 1 });
type Row = ReturnType<typeof computer> & { own?: boolean };
const loaded = { relayUrl: "https://relay.example", person: null, channels: [], computers: [computer("old")] as Row[], phones: [], pending: [], personalities: [] };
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

test("an older app gets the list as this page last knew it, so a computer the page hasn't heard of is missing", async () => {
  delete kiwi["forgetComputer"];
  let kept = [computer("old"), computer("late")];
  kiwi["saveComputers"] = async (list: typeof kept) => void (kept = list);
  await forgetComputer("old");
  expect(kept).toEqual([]);
});

test("this computer is never forgotten, with a new app or an older one", async () => {
  push({ ...loaded, computers: [{ ...computer("here"), own: true }, computer("old")] });
  kiwi["saveComputers"] = async () => void asked.push("saved");
  kiwi["forgetComputer"] = async () => void asked.push("forgot");
  await expect(forgetComputer("here")).rejects.toThrow("stays");
  delete kiwi["forgetComputer"];
  await expect(forgetComputer("here")).rejects.toThrow("stays");
  expect(asked).toEqual([]);
  expect(names()).toEqual(["here", "old"]);
});
