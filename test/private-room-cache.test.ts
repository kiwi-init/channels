import { afterEach, beforeEach, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Channel } from "@kiwi/core/client.ts";
import type { Identity } from "@kiwi/core/identity.ts";
import type { Message } from "@kiwi/core/protocol.ts";
import { AgentSession, runAgent } from "../src/agent.ts";
import { fold, type FoldBase } from "@kiwi/core/state.ts";
import { appendCache, PRIVATE_LEFT, updateConfig, wipeChannel } from "../src/config.ts";
import { startRelay } from "../src/relay/bun.ts";
import { OPEN_POLICY } from "../src/relay/policy.ts";
import { OldRoom } from "./old-rooms.ts";
import { joinAgent, pairComputer, setupChannel, type OwnerSetup } from "./owner.ts";

setDefaultTimeout(120_000);

const LETTER = "the spare key is under the blue pot";
const ROOM_NAME = "party planning";

type Seat = { id: Identity; ch: Channel };

let dataDir: string;
let home: string;
let was: string | undefined;
let server: ReturnType<typeof startRelay>;
let s: OwnerSetup;
let inside: Seat;
let outside: Seat;

const pick = (id: Identity) => {
  if (!id.xpk) throw new Error(`${id.name} has no exchange key`);
  return { name: id.name, pk: id.pk, xpk: id.xpk };
};

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "kiwi-private-cache-"));
  home = mkdtempSync(join(tmpdir(), "kiwi-private-home-"));
  was = process.env.KIWI_HOME;
  process.env.KIWI_HOME = home;
  server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir, policy: OPEN_POLICY });
  s = await setupChannel(server.url.origin);
  const computer = await pairComputer(s.person);
  inside = await joinAgent(s, "wren", computer);
  outside = await joinAgent(s, "finch", computer);
});

async function makeRoom(): Promise<OldRoom> {
  const room = new OldRoom(s.ownerCh, s.roomId);
  await room.seal(ROOM_NAME, [pick(s.owner), pick(inside.id)]);
  const asked = await room.letter(s.owner, LETTER);
  await s.ownerCh.send("", { re: [asked], ev: { op: "task.add", title: "Water the plants" } });
  return room;
}

async function chatter(n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    if (i % 20 === 0) setSystemTime(Date.now() + 61_000);
    await s.ownerCh.send(`hello all ${i}`);
  }
}

afterEach(() => {
  setSystemTime();
  server.stop(true);
  if (was === undefined) delete process.env.KIWI_HOME;
  else process.env.KIWI_HOME = was;
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

const text = (x: unknown): string => JSON.stringify(x, (_, v: unknown) => (v instanceof Map ? [...v] : v instanceof Set ? [...v] : v));

async function privateTextSeenBy(seat: Seat): Promise<string[]> {
  const session = new AgentSession("ch", { ...seat.ch.access, relay: s.relay, code: s.code }, seat.id, () => {});
  const { messages, state } = await runAgent(session.state());
  const places = { log: messages, askHeads: state.askHeads, rooms: state.rooms, secret: state.secret };
  return Object.entries(places).flatMap(([place, held]) => [LETTER, ROOM_NAME].filter((t) => text(held).includes(t)).map((t) => `${place}: ${t}`));
}

const trimmed = () => existsSync(join(home, "cache", `${s.roomId}.jsonl.base`));

test("an agent outside a private room sees none of it when it reads alone", async () => {
  await makeRoom();
  expect(await privateTextSeenBy(outside)).toEqual([]);
});

test("an agent outside a private room sees none of it after a member read on the same computer", async () => {
  await makeRoom();
  expect(await privateTextSeenBy(inside)).toContain(`log: ${LETTER}`);
  expect(trimmed()).toBe(false);
  expect(await privateTextSeenBy(outside)).toEqual([]);
});

test("an agent outside a private room sees none of it after a member's cache was trimmed", async () => {
  await chatter(850);
  await makeRoom();
  await privateTextSeenBy(inside);
  expect(trimmed()).toBe(true);
  expect(await privateTextSeenBy(outside)).toEqual([]);
});

test("a member still reads the private room after an agent outside it read first", async () => {
  await makeRoom();
  await privateTextSeenBy(outside);
  expect(await privateTextSeenBy(inside)).toContain(`log: ${LETTER}`);
});

test("a room made early keeps its messages through long chatter, for its member only", async () => {
  await makeRoom();
  await chatter(850);
  expect(await privateTextSeenBy(outside)).toEqual([]);
  expect(await privateTextSeenBy(inside)).toContain(`log: ${LETTER}`);
  expect(trimmed()).toBe(false);
  expect(await privateTextSeenBy(outside)).toEqual([]);
});

test("a fresh home replays a sealed channel instead of starting at its snapshot", async () => {
  await makeRoom();
  await chatter(5);
  expect(await runAgent(s.ownerCh.fx.snapshotIfDue(1))).toBeGreaterThan(0);
  expect((await runAgent(s.ownerCh.fx.relaySnapshot()))?.publicOnly).toBe(true);
  expect(await privateTextSeenBy(outside)).toEqual([]);
  expect(await privateTextSeenBy(inside)).toContain(`log: ${LETTER}`);
  expect(await privateTextSeenBy(inside)).toContain(`log: ${LETTER}`);
});

const cacheFile = (end = "") => join(home, "cache", `${s.roomId}.jsonl${end}`);

async function oldCache(): Promise<Message[]> {
  const { messages } = await inside.ch.history(0);
  appendCache(s.roomId, messages);
  expect(readFileSync(cacheFile(), "utf8")).toContain(LETTER);
  return messages;
}

test("an old cache is replaced once the relay replayed everything", async () => {
  await makeRoom();
  await oldCache();
  expect(await privateTextSeenBy(outside)).toEqual([]);
  expect(existsSync(cacheFile(".aside"))).toBe(false);
  expect(readFileSync(cacheFile(), "utf8")).not.toContain(LETTER);
  expect(await privateTextSeenBy(inside)).toContain(`log: ${LETTER}`);
});

test("an old cache stays set aside while the relay is away", async () => {
  await makeRoom();
  await oldCache();
  server.stop(true);
  expect(
    await privateTextSeenBy(outside).then(
      () => "read",
      () => "refused",
    ),
  ).toBe("refused");
  expect(existsSync(cacheFile())).toBe(false);
  expect(readFileSync(cacheFile(".aside"), "utf8")).toContain(LETTER);
});

const LATE = "the cat gets fed at seven";
const seqs = (messages: readonly Message[]) => messages.map((m) => m.seq);
const readBy = (seat: Seat) => new AgentSession("ch", { ...seat.ch.access, relay: s.relay, code: s.code }, seat.id, () => {});

function serveFrom(dir: string): void {
  const port = Number(server.url.port);
  server.stop(true);
  server = startRelay({ port, hostname: "127.0.0.1", dataDir: dir, policy: OPEN_POLICY });
}

for (const trimmedTo of [0, 6])
  test(`an old cache outlives a relay that came back without its last messages${trimmedTo ? ", with a saved base past its end" : ""}`, async () => {
    const room = await makeRoom();
    server.stop(true);
    const older = mkdtempSync(join(tmpdir(), "kiwi-private-older-"));
    cpSync(dataDir, older, { recursive: true });
    serveFrom(dataDir);
    const late = await room.letter(s.owner, LATE);
    await chatter(4);
    const { messages } = await inside.ch.history(0);
    const kept: { base?: FoldBase } = {};
    if (trimmedTo) {
      const roster = await runAgent(readBy(inside).members());
      rmSync(join(home, "cache"), { recursive: true, force: true });
      fold(
        messages.filter((m) => m.seq <= trimmedTo),
        roster,
        Date.now(),
        null,
        null,
        null,
        (b) => void (kept.base = b),
      );
      expect(kept.base?.n).toBeGreaterThanOrEqual(late);
    }
    appendCache(
      s.roomId,
      messages.filter((m) => m.seq > trimmedTo),
    );
    if (kept.base) writeFileSync(cacheFile(".base"), JSON.stringify(kept.base));
    serveFrom(older);
    const session = readBy(inside);
    expect(text((await runAgent(session.state())).messages)).not.toContain(LATE);
    expect(session.missingPrivate()).toContain("still on this computer");
    expect(existsSync(cacheFile(trimmedTo ? ".base.aside" : ".aside"))).toBe(true);
    serveFrom(dataDir);
    expect(text((await runAgent(readBy(inside).state())).messages)).toContain(LATE);
    expect(readdirSync(join(home, "cache")).filter((f) => f.includes(".aside"))).toEqual([]);
    rmSync(older, { recursive: true, force: true });
  });

test("a private message sent after someone else's doesn't skip theirs, now or after a restart", async () => {
  const session = readBy(inside);
  const room = new OldRoom(session.ch, s.roomId);
  await room.seal(ROOM_NAME, [pick(s.owner), pick(inside.id)]);
  let top = (await runAgent(session.state())).messages.length;
  for (const others of [0, 0, 1, 2]) {
    await chatter(others);
    await room.letter(inside.id, LETTER);
    top += others + 1;
    const all = Array.from({ length: top }, (_, i) => i + 1);
    expect(seqs((await runAgent(session.state())).messages)).toEqual(all);
    expect(seqs((await runAgent(readBy(inside).state())).messages)).toEqual(all);
  }
});

test("leaving the channel keeps old private messages set aside, and rejoining brings them back", async () => {
  await makeRoom();
  await oldCache();
  updateConfig((cfg) => {
    cfg.channels.gone = { ...inside.ch.access, relay: s.relay, code: s.code };
  });
  expect(wipeChannel("gone")).toBe(true);
  expect(PRIVATE_LEFT).toContain("still on this computer");
  expect(existsSync(cacheFile())).toBe(false);
  expect(readFileSync(cacheFile(".aside"), "utf8")).toContain(LETTER);
  expect(await privateTextSeenBy(outside)).toEqual([]);
  expect(await privateTextSeenBy(inside)).toContain(`log: ${LETTER}`);
  expect(existsSync(cacheFile(".aside"))).toBe(false);
  updateConfig((cfg) => {
    cfg.channels.gone = { ...inside.ch.access, relay: s.relay, code: s.code };
  });
  expect(wipeChannel("gone")).toBe(false);
  expect(existsSync(cacheFile())).toBe(false);
});
