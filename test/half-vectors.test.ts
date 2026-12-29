import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { packRow, openRow } from "@kiwi/core/cache-row.ts";
import { received } from "@kiwi/core/client/history.ts";
import { open } from "@kiwi/core/crypto.ts";
import { verify } from "@kiwi/core/identity.ts";
import { NAME_RE, readRecord } from "@kiwi/core/membership.ts";
import { openLetter } from "@kiwi/core/private-room.ts";
import { wellFormed } from "@kiwi/core/protocol.ts";
import { openSnapshot } from "@kiwi/core/snapshot.ts";
import v from "../rust/kiwi-core/vectors/halves.json";
import { cachePath, readCache } from "../src/config/cache.ts";

const home = mkdtempSync(join(tmpdir(), "kiwi-halves-"));
const was = process.env.KIWI_HOME;
beforeAll(() => void (process.env.KIWI_HOME = home));
afterAll(() => {
  if (was === undefined) delete process.env.KIWI_HOME;
  else process.env.KIWI_HOME = was;
  rmSync(home, { recursive: true, force: true });
});

const at = (value: unknown, path: string): unknown =>
  path
    .split("/")
    .slice(1)
    .reduce<unknown>((x, k) => (x && typeof x === "object" ? Reflect.get(x, k) : undefined), value);

async function read(sent: unknown) {
  if (!wellFormed(sent)) throw new Error("not well formed");
  return received(sent, 1, 1, await verify(sent));
}

test("a message is checked as it was sent and read with whole characters", async () => {
  for (const c of v.messages) {
    const m = await read(await open(v.key, v.room, c.iv, c.ct));
    expect([c.name, at(m, c.path), m.sigOk]).toEqual([c.name, c.want, c.sigOk]);
  }
});

test("a letter in a members-only room reads the same way", async () => {
  for (const c of v.letters) {
    const m = await read(await openLetter(v.room, c, v.key));
    expect([c.name, m.body, m.sigOk]).toEqual([c.name, c.want, true]);
  }
});

test("a member record reads the same way, and no half ever makes a name", async () => {
  for (const c of v.records) {
    const r = await readRecord(v.key, c.box, v.room, v.member, v.owner);
    expect([c.name, r?.member.about ?? null]).toEqual([c.name, c.want]);
  }
  expect(NAME_RE.test("wren\ufffd")).toBe(false);
});

test("a saved base and an old cache line read the same way", async () => {
  const base = await openSnapshot({ roomId: v.room, ownerPk: v.owner, ownerXpk: v.ownerXpk, epoch: 0, keys: { "0": v.key } }, v.snapshot.env);
  expect(base?.tasks[0]?.title).toBe(v.snapshot.want);
  mkdirSync(dirname(cachePath(v.room)), { recursive: true });
  writeFileSync(cachePath(v.room), v.cache.text);
  expect(readCache(v.room).map((m) => m.body)).toEqual([v.cache.want]);
});

test("a kept row stays a checked one after its half was replaced", async () => {
  const c = v.messages.find((x) => x.name === "first half in body");
  if (!c) throw new Error("no such case");
  const m = await read(await open(v.key, v.room, c.iv, c.ct));
  const again = await openRow(await packRow(v.key, v.room, 0, m), v.room, { "0": v.key });
  expect(again).toMatchObject({ body: c.want, sigOk: true });
});
