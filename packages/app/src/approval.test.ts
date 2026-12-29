import { afterEach, expect, mock, test } from "bun:test";

import type { Watches } from "@kiwi/channel/watch.ts";

type Watched = Parameters<Parameters<Watches["watch"]>[1]>[0];

const store = new Map<string, string>();
globalThis.localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
  clear: () => store.clear(),
  key: () => null,
  length: 0,
} as Storage;
globalThis.window ??= globalThis as unknown as Window & typeof globalThis;

let readable = true;
let approvals: unknown[] = [];
let kick: (ev: Watched) => void = () => {};

const link = {
  history: async () => {
    if (!readable) throw new Error("the relay is away");
    return { messages: [] };
  },
  cutDevices: async () => [],
  tendDelegations: async () => ({}),
  requests: async () => [],
  autoApprove: async (_person: string, _personalities: unknown, _mine: unknown, lists: unknown) => {
    approvals.push(lists);
    return [];
  },
};

void mock.module("@kiwi/channel/store.ts", () => ({ loadMember: () => ({ identity: { pk: "owner" }, access: { ownerPk: "owner" } }) }));
void mock.module("@kiwi/channel/channel-ops.ts", () => ({
  linkOf: () => link,
  watches: () => ({ watch: (_: string, on: (ev: Watched) => void) => ((kick = on), () => {}) }),
}));
void mock.module("@kiwi/secrets/secrets.ts", () => ({ bridge: () => null, secrets: () => ({ person: { pk: "person" }, computers: [], personalities: [] }) }));

const { startAutoApproval } = await import("./approval");

afterEach(() => {
  approvals = [];
  readable = true;
});

test("nobody is let in on their own while the channel's device lists can't be read", async () => {
  const stop = startAutoApproval(["mc2-a"]);
  readable = false;
  kick({ _tag: "Request" } as unknown as Watched);
  await Bun.sleep(50);
  expect(approvals).toEqual([]);
  readable = true;
  kick({ _tag: "Request" } as unknown as Watched);
  for (let i = 0; i < 100 && !approvals.length; i++) await Bun.sleep(10);
  expect(approvals).toEqual([new Map()]);
  stop();
});
