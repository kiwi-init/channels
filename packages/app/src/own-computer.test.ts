import { afterAll, beforeEach, expect, mock, test } from "bun:test";

const touched: string[] = [];
const link = {
  dropDelegates: async (pks: string[]) => void touched.push(`drop ${pks.join()}`),
  members: async () => [
    { pk: "a1", name: "bold-fox", from: { pk: "here" } },
    { pk: "a2", name: "calm-owl", from: { pk: "old" } },
  ],
  remove: async (pk: string) => void touched.push(`remove ${pk}`),
};
mock.module("@kiwi/channel/store.ts", () => ({ allMembers: () => [{ identity: { pk: "me" }, access: { ownerPk: "me" } }] }));
mock.module("@kiwi/channel/channel-ops.ts", () => ({ linkOf: () => link }));

const computer = (machinePk: string, own = false) => ({ label: machinePk, os: "linux", machinePk, machineXpk: "x", personPk: "me", at: 1, ...(own ? { own: true } : {}) });
const g = globalThis as { window?: unknown };
const was = g.window;
g.window = {
  addEventListener: () => {},
  kiwi: {
    getSnapshot: () => ({ relayUrl: "", person: null, channels: [], computers: [computer("here", true), computer("old")], phones: [], pending: [], personalities: [] }),
    onStore: () => {},
    forgetComputer: async (pk: string) => void touched.push(`forget ${pk}`),
  },
};
const { removeComputer } = await import("./computers.ts");

afterAll(() => {
  g.window = was;
});
beforeEach(() => {
  touched.length = 0;
});

test("this computer is refused before any of its agents are touched", async () => {
  await expect(removeComputer("here")).rejects.toThrow("stays");
  expect(touched).toEqual([]);
});

test("another computer goes with its agents", async () => {
  expect(await removeComputer("old")).toEqual(["calm-owl"]);
  expect(touched).toEqual(["drop old", "remove a2", "forget old"]);
});
