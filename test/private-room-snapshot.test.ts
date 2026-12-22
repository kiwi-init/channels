import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Channel } from "@kiwi/core/client.ts";
import type { Identity } from "@kiwi/core/identity.ts";
import { AgentSession, runAgent } from "../src/agent.ts";
import { saveIdentity } from "../src/config.ts";
import { openOwnerSession } from "../src/owner.ts";
import { startRelay } from "../src/relay/bun.ts";
import { OPEN_POLICY } from "../src/relay/policy.ts";
import { fold, rosterOf, type FoldBase } from "@kiwi/core/state.ts";
import { OldRoom } from "./old-rooms.ts";
import { joinAgent, pairComputer, setupChannel, storeSnapshot, type OwnerSetup } from "./owner.ts";

setDefaultTimeout(60_000);

const LETTER = "the spare key is under the blue pot";
const PRIVATE_ASK = "should the surprise party be on friday";
const ROOM_NAME = "party planning";

let dataDir: string;
let home: string;
let was: string | undefined;
let server: ReturnType<typeof startRelay>;
let s: OwnerSetup;
let inside: { id: Identity; ch: Channel };
let outside: { id: Identity; ch: Channel };

const pick = (id: Identity) => {
  if (!id.xpk) throw new Error(`${id.name} has no exchange key`);
  return { name: id.name, pk: id.pk, xpk: id.xpk };
};

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "kiwi-private-base-"));
  home = mkdtempSync(join(tmpdir(), "kiwi-private-home-"));
  was = process.env.KIWI_HOME;
  process.env.KIWI_HOME = home;
  server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir, policy: { ...OPEN_POLICY, bytesPerChannel: 20_000 } });
  s = await setupChannel(server.url.origin);
  const computer = await pairComputer(s.person);
  inside = await joinAgent(s, "wren", computer);
  outside = await joinAgent(s, "finch", computer);
  const room = new OldRoom(s.ownerCh, s.roomId);
  await room.seal(ROOM_NAME, [pick(s.owner), pick(inside.id)]);
  const asked = await room.letter(s.owner, LETTER);
  await room.letter(s.owner, PRIVATE_ASK);
  await s.ownerCh.send("", { re: [asked], ev: { op: "task.add", title: "Water the plants" } });
});

afterEach(() => {
  server.stop(true);
  if (was === undefined) delete process.env.KIWI_HOME;
  else process.env.KIWI_HOME = was;
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

async function published(): Promise<string> {
  saveIdentity(s.owner, s.roomId);
  const owner = await runAgent(openOwnerSession("ch", { ...s.access, relay: s.relay, code: s.code }, s.owner.name));
  expect(await runAgent(owner.snapshot())).toBeGreaterThan(0);
  const base = await new Channel(outside.ch.access, s.relay, outside.id).snapshot();
  if (!base) throw new Error("the outsider got no base");
  return JSON.stringify(base);
}

const privateTextIn = (text: string) => [LETTER, PRIVATE_ASK, ROOM_NAME].filter((t) => text.includes(t));

test("the base an owner session publishes holds nothing from a private room", async () => {
  expect(privateTextIn(await published())).toEqual([]);
});

test("the published base holds nothing from a private room a member read on the same computer", async () => {
  const member = new AgentSession("ch", { ...inside.ch.access, relay: s.relay, code: s.code }, inside.id, () => {});
  const { messages } = await runAgent(member.state());
  expect(privateTextIn(JSON.stringify(messages))).toEqual([LETTER, PRIVATE_ASK, ROOM_NAME]);
  expect(privateTextIn(await published())).toEqual([]);
});

async function leakedSnapshot(): Promise<FoldBase> {
  const { messages } = await inside.ch.history(0);
  const kept: { base?: FoldBase } = {};
  fold(messages, rosterOf(await s.ownerCh.members()), Date.now(), null, null, null, (b) => void (kept.base = b));
  if (!kept.base) throw new Error("no base");
  expect(privateTextIn(JSON.stringify(kept.base))).toEqual([LETTER, PRIVATE_ASK, ROOM_NAME]);
  await storeSnapshot(s, kept.base);
  return kept.base;
}

test("the app rebuilds an unverified snapshot from the whole log", async () => {
  await leakedSnapshot();
  await s.ownerCh.send("one more");
  expect(await runAgent(s.ownerCh.fx.snapshotIfDue(1))).toBeGreaterThan(0);
  const next = await runAgent(s.ownerCh.fx.relaySnapshot());
  expect(next?.publicOnly).toBe(true);
  expect(next?.tasks.map((t) => t.title)).toEqual(["Water the plants"]);
  expect(privateTextIn(JSON.stringify(next))).toEqual([]);
});

test("a channel whose start is gone carries its board on without message text", async () => {
  const leaked = await leakedSnapshot();
  let sent = 0;
  while (sent < 80 && (await s.ownerCh.history(0)).first === 1) await s.ownerCh.send(`m${sent++} ${"x".repeat(400)}`);
  expect((await s.ownerCh.history(0)).first).toBeGreaterThan(1);
  for (const round of [1, 2]) {
    await s.ownerCh.send(`round ${round}`);
    expect(await runAgent(s.ownerCh.fx.snapshotIfDue(1))).toBeGreaterThan(leaked.n);
    const next = await runAgent(s.ownerCh.fx.relaySnapshot());
    expect(next?.publicOnly).toBeUndefined();
    expect(next?.tasks.map((t) => t.title)).toEqual(["Water the plants"]);
    expect(privateTextIn(JSON.stringify(next))).toEqual([]);
  }
  const agent = new AgentSession("ch", { ...outside.ch.access, relay: s.relay, code: s.code }, outside.id, () => {});
  const { state } = await runAgent(agent.state());
  expect([...state.tasks.values()].map((t) => t.title)).toEqual(["Water the plants"]);
});
