import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openRows, packRow } from "@kiwi/core/cache-row.ts";
import { Channel } from "@kiwi/core/client.ts";
import { generateIdentity, type Identity } from "@kiwi/core/identity.ts";
import { fold, rosterOf } from "@kiwi/core/state.ts";
import { startRelay } from "../src/relay/bun.ts";
import { joinPerson, setupChannel } from "./owner.ts";

setDefaultTimeout(60_000);

const dataDir = mkdtempSync(join(tmpdir(), "kiwi-room-order-"));
let server: ReturnType<typeof startRelay>;

beforeAll(() => {
  server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir });
});
afterAll(() => {
  server.stop(true);
  rmSync(dataDir, { recursive: true, force: true });
});

const pick = (id: Identity) => ({ name: id.name, pk: id.pk, xpk: id.xpk! });

async function channel() {
  const s = await setupChannel(server.url.origin);
  const ana = await joinPerson(s, "ana", await generateIdentity("ana-person"));
  const bo = await joinPerson(s, "bo", await generateIdentity("bo-person"));
  const access = s.ownerCh.access;
  const key = access.keys[String(access.epoch)]!;
  const all = async () => (await s.ownerCh.history(0)).messages;
  return {
    s,
    ana,
    bo,
    head: async () => (await all()).at(-1)!.seq,
    members: async (room: string) =>
      fold(await all(), rosterOf(await s.ownerCh.members()))
        .rooms.get(room)
        ?.members?.map((m) => m.name),
    opens: (id: Identity) => new Channel(access, server.url.origin, id),
    page: async (ch: Channel, ...seqs: number[]) => {
      const lines = (await all()).filter((m) => seqs.includes(m.seq));
      const rows = await Promise.all(lines.map((m) => packRow(key, access.roomId, access.epoch, m)));
      await ch.learnRooms(await openRows(rows, access.roomId, access.keys));
    },
  };
}

test("a change of members is always sent", async () => {
  const { s, ana, bo, members, opens, page } = await channel();
  const room = await s.ownerCh.makeRoom("hut", [pick(ana.id), pick(bo.id)]);
  const without = (await s.ownerCh.changeRoom(room, { members: [pick(ana.id)] }))!;
  const withBo = (await s.ownerCh.changeRoom(room, { members: [pick(ana.id), pick(bo.id)] }))!;

  const app = opens(s.owner);
  await page(app, withBo);
  await page(app, without);
  expect(await app.changeRoom(room, { members: [pick(ana.id)] })).toBeNumber();
  expect(await members(room)).toEqual([s.owner.name, "ana"]);
});

test("the rooms we're sent follow the newest list, whatever page is opened after it", async () => {
  const { s, ana, bo, head, opens, page } = await channel();
  const room = await s.ownerCh.makeRoom("den", [pick(ana.id), pick(bo.id)]);
  const made = await head();
  const out = (await s.ownerCh.changeRoom(room, { members: [pick(ana.id)] }))!;

  const bos = opens(bo.id);
  await page(bos, out);
  await page(bos, made);
  expect(await bos.sentRooms()).toEqual(["general"]);

  const anas = opens(ana.id);
  await page(anas, made, out);
  const left = await anas.leaveRoom(room);
  await page(anas, made);
  expect(await anas.sentRooms()).toEqual(["general"]);
  const back = (await s.ownerCh.changeRoom(room, { members: [pick(ana.id)] }))!;
  await page(anas, back);
  await page(anas, left);
  expect(await anas.sentRooms()).toEqual(["general", room]);
});

test("someone who left is taken in again", async () => {
  const { s, ana, members } = await channel();
  const room = await s.ownerCh.makeRoom("attic", [pick(ana.id)]);
  await ana.ch.history(0);
  await ana.ch.leaveRoom(room);
  expect(await members(room)).toEqual([s.owner.name]);
  expect(await s.ownerCh.changeRoom(room, { members: [pick(ana.id)] })).toBeNumber();
  expect(await members(room)).toEqual([s.owner.name, "ana"]);
});
