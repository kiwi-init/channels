import { afterAll, beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Channel } from "@kiwi/core/client.ts";
import { leftUnsaid } from "@kiwi/core/left-unsaid.ts";
import { isQuiet } from "@kiwi/core/protocol.ts";
import { fold, rosterOf, type ChannelState } from "@kiwi/core/state.ts";
import type { Delivery } from "../src/agent/shared.ts";
import { wants } from "../src/agent/wants.ts";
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
let allowed = 0;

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
      if (trouble === "refuses the post" && posts && allowed-- <= 0) return broken();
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
  allowed = 0;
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

async function missing(): Promise<[string[], number]> {
  const now = await state();
  return [leftUnsaid(await s.ownerCh.members(), now.gone), now.head];
}

const tidyUp = async (ch: Channel) => ch.sayWhoLeft(...(await missing()));

const device = () => new Channel(s.ownerCh.access, between.url.origin, s.owner);

async function leftWithoutAWord(...names: string[]): Promise<string[]> {
  const pks: string[] = [];
  for (const name of names) {
    const { id, ch } = await joined(name);
    await s.ownerCh.setCanPost(id.pk, false);
    await ch.leave();
    pks.push(id.pk);
  }
  return pks;
}

const entriesOf = async (pks: readonly string[]) => (await Promise.all(pks.map(traces))).map((t) => t.entries);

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
  await ch.leave();
  expect(await traces(id.pk)).toEqual({ entries: 1, listed: false });
});

test("a second try after the channel was closed and opened again writes no second entry", async () => {
  const { id, ch } = await joined("cleo");
  trouble = "refuses the leaving";
  await expect(ch.leave()).rejects.toThrow("cleo is logged as gone");
  trouble = null;
  await new Channel(ch.access, between.url.origin, id).leave();
  expect(await traces(id.pk)).toEqual({ entries: 1, listed: false });
});

test("one let back in whose key was never off the list writes an entry again", async () => {
  const { id, ch } = await joined("cora");
  trouble = "refuses the leaving";
  await expect(ch.leave()).rejects.toThrow("cora is logged as gone");
  trouble = null;
  await s.ownerCh.send("let cora back in", { kind: "event", ev: { op: "member.back", member: "cora", pk: id.pk } });
  await ch.leave();
  expect(await traces(id.pk)).toEqual({ entries: 2, listed: false });
});

test("a key that may only read leaves without the entry, and the owner's device writes it once", async () => {
  const { id, ch } = await joined("dee");
  await s.ownerCh.setCanPost(id.pk, false);
  await ch.leave();
  expect(await traces(id.pk)).toEqual({ entries: 0, listed: false });
  await tidyUp(s.ownerCh);
  expect(await traces(id.pk)).toEqual({ entries: 1, listed: false });
  expect((await state()).gone.has(id.pk)).toBe(true);
  await tidyUp(s.ownerCh);
  expect(await traces(id.pk)).toEqual({ entries: 1, listed: false });
});

test("the owner's device doesn't call a key gone that is back by the time it writes", async () => {
  const { id } = await joined("eve");
  await s.ownerCh.sayWhoLeft([id.pk], (await state()).head);
  expect(await traces(id.pk)).toEqual({ entries: 0, listed: true });
});

test("on hold an agent can still leave", async () => {
  const { id, ch } = await joined("fay");
  await s.ownerCh.send("stop", { kind: "event", ev: { op: "hold.set", on: true } });
  await ch.leave();
  expect((await state()).gone.has(id.pk)).toBe(true);
  await s.ownerCh.send("go on", { kind: "event", ev: { op: "hold.set", on: false } });
});

test("two of the owner's devices that tidy up at the same moment write each entry once", async () => {
  const pks = await leftWithoutAWord("gil", "hal", "ida");
  const seen = await missing();
  await Promise.all([device().sayWhoLeft(...seen), device().sayWhoLeft(...seen)]);
  expect(await entriesOf(pks)).toEqual([1, 1, 1]);
});

test("a device that still sees the log of before finds the entries another device wrote", async () => {
  const pks = await leftWithoutAWord("jan");
  const seen = await missing();
  expect(await device().sayWhoLeft(...seen)).toBe(1);
  expect(await device().sayWhoLeft(...seen)).toBe(0);
  expect(await entriesOf(pks)).toEqual([1]);
});

test("stopped in the middle, the tidying goes on later and repeats nothing", async () => {
  const pks = await leftWithoutAWord("kai", "lea", "mio");
  const seen = await missing();
  allowed = 1;
  trouble = "refuses the post";
  await expect(device().sayWhoLeft(...seen)).rejects.toThrow("the disk is full");
  expect((await entriesOf(pks)).toSorted()).toEqual([0, 0, 1]);
  trouble = null;
  expect(await device().sayWhoLeft(...seen)).toBe(2);
  expect(await entriesOf(pks)).toEqual([1, 1, 1]);
});

test("a key that came back and left again without a word gets a second entry", async () => {
  const { id, ch } = await joined("ned");
  await ch.leave();
  await s.ownerCh.send("let ned back in", { kind: "event", ev: { op: "member.back", member: "ned", pk: id.pk } });
  await tidyUp(s.ownerCh);
  expect(await traces(id.pk)).toEqual({ entries: 2, listed: false });
});

test("an entry written afterwards reaches no agent and makes no row", async () => {
  const [pk] = await leftWithoutAWord("oli");
  const reader = await joined("pam");
  await tidyUp(s.ownerCh);
  const { messages } = await s.ownerCh.history(0);
  const entry = messages.find((m) => m.ev?.op === "member.gone" && m.ev.pk === pk);
  if (!entry) throw new Error("no entry");
  expect(isQuiet(entry)).toBe(true);
  const now = await state();
  const ways: Delivery[] = [{}, { chat: true }, { loop: true }, { forMe: true }];
  for (const d of ways) expect(wants(reader.id.name, entry, now, d)).toBe(false);
});
