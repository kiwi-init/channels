import { afterEach, beforeEach, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Channel } from "@kiwi/core/client.ts";
import type { Identity } from "@kiwi/core/identity.ts";
import { AgentSession, runAgent } from "../src/agent.ts";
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
  const room = new OldRoom(s.ownerCh, s.roomId);
  await room.seal(ROOM_NAME, [pick(s.owner), pick(inside.id)]);
  const asked = await room.letter(s.owner, LETTER);
  await s.ownerCh.send("", { re: [asked], ev: { op: "task.add", title: "Water the plants" } });
});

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
  expect(await privateTextSeenBy(outside)).toEqual([]);
});

test("an agent outside a private room sees none of it after a member read on the same computer", async () => {
  expect(await privateTextSeenBy(inside)).toContain(`log: ${LETTER}`);
  expect(trimmed()).toBe(false);
  expect(await privateTextSeenBy(outside)).toEqual([]);
});

test("an agent outside a private room sees none of it after a member's cache was trimmed", async () => {
  for (let i = 0; i < 850; i++) {
    if (i % 20 === 0) setSystemTime(Date.now() + 61_000);
    await s.ownerCh.send(`hello all ${i}`);
  }
  await privateTextSeenBy(inside);
  expect(trimmed()).toBe(true);
  expect(await privateTextSeenBy(outside)).toEqual([]);
});

test("a member still reads the private room after an agent outside it read first", async () => {
  await privateTextSeenBy(outside);
  expect(await privateTextSeenBy(inside)).toContain(`log: ${LETTER}`);
});
