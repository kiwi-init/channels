import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendCache, fileBlobs, loadConfig, loadIdentity, updateConfig, wipeChannel } from "../src/config.ts";
import { fileAnswerMemory, fileRecordMemory } from "../src/config/cache.ts";
import { generateIdentity } from "@kiwi/core/identity.ts";
import type { Member } from "@kiwi/core/membership.ts";

let home = "";
const prevHome = process.env.KIWI_HOME;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "kiwi-wipe-"));
  process.env.KIWI_HOME = home;
});

afterEach(() => {
  if (prevHome === undefined) delete process.env.KIWI_HOME;
  else process.env.KIWI_HOME = prevHome;
  rmSync(home, { recursive: true, force: true });
});

const member = (pk: string): Member => ({ pk, xpk: `${pk}-x`, name: pk, kind: "agent", at: 1, active: true }) as unknown as Member;

test("a channel that's gone takes its cached member records with it, and leaves another channel's", async () => {
  updateConfig((c) => {
    c.channels["gone"] = { roomId: "room-gone", ownerPk: "o", ownerXpk: "x", epoch: 0, keys: {}, relay: "http://127.0.0.1:1", code: "mc2-a" };
    c.channels["kept"] = { roomId: "room-kept", ownerPk: "o", ownerXpk: "x", epoch: 0, keys: {}, relay: "http://127.0.0.1:1", code: "mc2-b" };
  });
  await loadIdentity("ash", "room-gone");
  await loadIdentity("ash", "room-kept");
  fileRecordMemory.set("room-gone", "pk1", member("pk1"));
  fileRecordMemory.set("room-kept", "pk2", member("pk2"));
  expect(fileRecordMemory.get("room-gone", "pk1")?.pk).toBe("pk1");
  wipeChannel("gone", "room-gone");
  expect(fileRecordMemory.get("room-gone", "pk1")).toBeNull();
  expect(existsSync(join(home, "records", "room-gone.json"))).toBe(false);
  expect(fileRecordMemory.get("room-kept", "pk2")?.pk).toBe("pk2");
});

test("what a read still wants to save after the channel is gone is not saved", async () => {
  const room = "c".repeat(32);
  updateConfig((c) => {
    c.channels["gone"] = { roomId: room, ownerPk: "o", ownerXpk: "x", epoch: 0, keys: {}, relay: "http://127.0.0.1:1", code: "mc2-a" };
  });
  await loadIdentity("ash", room);
  const blob = "d".repeat(64);
  const save = () => {
    appendCache(room, [{ v: 1, id: "1", from: "ash", kind: "msg", body: "hello", ts: 1, seq: 1 } as never]);
    fileRecordMemory.set(room, "pk1", member("pk1"));
    fileAnswerMemory.set(room, "info", { etag: "1", data: {} } as never);
    fileBlobs().set(room, blob, new Uint8Array([1]));
  };
  const saved = () => ["cache", "records", "answers"].flatMap((d) => readdirSync(join(home, d), { recursive: true, encoding: "utf8" })).filter((f) => f.includes(room));
  save();
  expect(saved().length).toBeGreaterThanOrEqual(5);
  expect(fileBlobs().get(room, blob)).not.toBeNull();
  wipeChannel("gone", room);
  save();
  expect(saved()).toEqual([]);
});

test("a channel's keys go only when each file holds the key it is named for, and what isn't a key stays", async () => {
  const room = "r".repeat(32);
  const boss = await loadIdentity("boss", room);
  await loadIdentity("ash", room);
  const entry = { roomId: room, ownerPk: boss.pk, ownerXpk: "x", epoch: 0, keys: {}, relay: "http://127.0.0.1:1", code: "mc2-a" };
  updateConfig((c) => {
    c.channels["mine"] = entry;
    c.channels["other"] = { ...entry, roomId: "room-other" };
  });
  const dir = join(home, "identities", room);
  const robin = join(dir, "robin.json");
  writeFileSync(robin, JSON.stringify(await generateIdentity("finch")));
  writeFileSync(join(dir, "notes.txt"), "not a key");
  const all = readdirSync(dir).sort();

  expect(() => wipeChannel("mine", room)).toThrow("doesn't hold robin's key");
  rmSync(robin);
  expect(readdirSync(dir).sort()).toEqual(all.filter((f) => f !== "robin.json"));
  wipeChannel("mine", room);
  expect(readdirSync(dir).sort()).toEqual(["boss.json", "notes.txt"]);
  expect(Object.keys(loadConfig().channels)).toEqual(["other"]);

  updateConfig((c) => {
    c.channels = { mine: entry };
  });
  wipeChannel("mine", room);
  expect(readdirSync(dir)).toEqual(["notes.txt"]);
});
