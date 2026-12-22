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
import { OldRoom } from "./old-rooms.ts";
import { joinAgent, pairComputer, setupChannel, type OwnerSetup } from "./owner.ts";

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
  server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir });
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
