import { afterAll, beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Channel } from "@kiwi/core/client.ts";
import { fold, rosterOf, type ChannelState } from "@kiwi/core/state.ts";
import { startRelay } from "../src/relay/bun.ts";
import { joinAgent, pairComputer, setupChannel, type OwnerSetup, type PairedComputer } from "./owner.ts";

setDefaultTimeout(120_000);

type Trouble = "refuses the post" | "loses the answer to the post" | "refuses the leaving" | null;

const dataDir = mkdtempSync(join(tmpdir(), "kiwi-leaving-"));
let server: ReturnType<typeof startRelay>;
let between: ReturnType<typeof Bun.serve>;
let s: OwnerSetup;
let computer: PairedComputer;
let trouble: Trouble = null;

const broken = () => Response.json({ error: "the disk is full" }, { status: 500 });

beforeAll(async () => {
  server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir });
  const relay = server.url.origin;
  between = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const { pathname, search } = new URL(req.url);
      const posts = req.method === "POST" && pathname.endsWith("/messages");
      if (trouble === "refuses the post" && posts) return broken();
      if (trouble === "refuses the leaving" && req.method === "DELETE") return broken();
      const answer = await fetch(`${relay}${pathname}${search}`, { method: req.method, headers: req.headers, body: req.body });
      return trouble === "loses the answer to the post" && posts ? broken() : answer;
    },
  });
  s = await setupChannel(relay);
  computer = await pairComputer(s.person);
});

beforeEach(() => {
  trouble = null;
});

afterAll(async () => {
  await between.stop(true);
  server.stop(true);
  rmSync(dataDir, { recursive: true, force: true });
});

async function joined(name: string) {
  const { id, ch } = await joinAgent(s, name, computer);
  return { id, ch: new Channel(ch.access, between.url.origin, id) };
}

async function state(): Promise<ChannelState> {
  return fold((await s.ownerCh.history(0)).messages, rosterOf(await s.ownerCh.members()), Date.now());
}

async function traces(pk: string) {
  const { messages } = await s.ownerCh.history(0);
  return { entries: messages.filter((m) => m.ev?.op === "member.gone" && m.ev.pk === pk).length, listed: (await s.ownerCh.members()).find((m) => m.pk === pk)?.active };
}

test("when the entry can't be written, leaving fails and says so, and nothing has changed", async () => {
  const { id, ch } = await joined("ana");
  trouble = "refuses the post";
  await expect(ch.leave()).rejects.toThrow("ana is still in the channel");
  expect(await traces(id.pk)).toEqual({ entries: 0, listed: true });
  trouble = null;
  await ch.leave();
  expect(await traces(id.pk)).toEqual({ entries: 1, listed: false });
});

test("when only the answer got lost, the entry is found and the leaving goes on", async () => {
  const { id, ch } = await joined("bo");
  trouble = "loses the answer to the post";
  await ch.leave();
  expect(await traces(id.pk)).toEqual({ entries: 1, listed: false });
});

test("a second try after the entry finishes the leaving without a second entry", async () => {
  const { id, ch } = await joined("cy");
  trouble = "refuses the leaving";
  await expect(ch.leave()).rejects.toThrow("cy is logged as gone, but the relay still lists its key");
  expect(await traces(id.pk)).toEqual({ entries: 1, listed: true });
  trouble = null;
  await ch.leave((await state()).gone.has(id.pk));
  expect(await traces(id.pk)).toEqual({ entries: 1, listed: false });
});

test("a key that may only read leaves without the entry, and the owner's device writes it once", async () => {
  const { id, ch } = await joined("dee");
  await s.ownerCh.setCanPost(id.pk, false);
  await ch.leave();
  expect(await traces(id.pk)).toEqual({ entries: 0, listed: false });
  await s.ownerCh.reconcilePosting(await state());
  expect(await traces(id.pk)).toEqual({ entries: 1, listed: false });
  expect((await state()).gone.has(id.pk)).toBe(true);
  await s.ownerCh.reconcilePosting(await state());
  expect(await traces(id.pk)).toEqual({ entries: 1, listed: false });
});

test("the owner's device doesn't call a key gone that is back by the time it writes", async () => {
  const { id } = await joined("eve");
  const old = (await s.ownerCh.members()).map((m) => (m.pk === id.pk ? { ...m, active: false } : m));
  await s.ownerCh.reconcilePosting(await state(), old);
  expect(await traces(id.pk)).toEqual({ entries: 0, listed: true });
});

test("on hold an agent can still leave", async () => {
  const { id, ch } = await joined("fay");
  await s.ownerCh.send("stop", { kind: "event", ev: { op: "hold.set", on: true } });
  await ch.leave();
  expect((await state()).gone.has(id.pk)).toBe(true);
  await s.ownerCh.send("go on", { kind: "event", ev: { op: "hold.set", on: false } });
});
