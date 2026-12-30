import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateIdentity } from "@kiwi/core/identity.ts";

const real = { ...fs };
const before = process.env.KIWI_HOME;
const home = real.mkdtempSync(join(tmpdir(), "kiwi-read-once-"));
let once = "";
let reads = 0;

const broken = (): never => {
  throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
};

void mock.module("node:fs", () => ({
  ...real,
  readFileSync: (path: fs.PathOrFileDescriptor, options?: BufferEncoding) => (once && path === once && ++reads > 1 ? broken() : real.readFileSync(path, { encoding: options ?? null })),
}));

const { dropKey, dropRoomKeys, identityDir, saveIdentity } = await import("../src/config/identities.ts");
const { loadConfig } = await import("../src/config/file.ts");

beforeEach(() => {
  once = "";
  reads = 0;
  process.env.KIWI_HOME = home;
  for (const f of real.readdirSync(home)) real.rmSync(join(home, f), { recursive: true, force: true });
});

afterAll(() => {
  void mock.module("node:fs", () => real);
  if (before === undefined) delete process.env.KIWI_HOME;
  else process.env.KIWI_HOME = before;
  real.rmSync(home, { recursive: true, force: true });
});

const channel = (ownerPk: string, roomId: string) => ({ roomId, ownerPk, ownerXpk: "x", epoch: 0, keys: {}, relay: "http://127.0.0.1:1", code: "mc2-a" });
const fileOf = (room: string, name: string) => join(identityDir(room), `${name}.json`);

test("the copy for the owned channel is made from the key that was checked, also when a second read would fail", async () => {
  const ash = await generateIdentity("ash");
  saveIdentity(ash, "r1");
  once = fileOf("r1", "ash");
  expect(dropKey({ channels: { other: channel(ash.pk, "r2") } }, "ash", { roomId: "r1", pk: ash.pk })).toBe(true);
  expect(reads).toBe(1);
  expect(JSON.parse(real.readFileSync(fileOf("r2", "ash"), "utf8"))).toEqual({ ...ash });
  expect(real.existsSync(once)).toBe(false);
});

test("a room's keys go only when each was read and checked", async () => {
  const ash = await generateIdentity("ash");
  saveIdentity(ash, "r1");
  once = fileOf("r1", "ash");
  expect(() => dropRoomKeys({ channels: { other: channel(ash.pk, "r2") } }, "r1")).toThrow("may be somebody's key");
  expect(JSON.parse(real.readFileSync(once, "utf8"))).toEqual({ ...ash });
});

test("a channel that can't be read, or a config that can't, is never taken for no channel", async () => {
  const ash = await generateIdentity("ash");
  saveIdentity(ash, "r1");
  for (const entry of ["torn", { ownerPk: 1, roomId: "r2" }])
    for (const part of ["channels", "aside"]) {
      real.writeFileSync(join(home, "config.json"), JSON.stringify({ channels: {}, [part]: { other: entry } }));
      expect(() => dropKey(loadConfig(), "ash", { roomId: "r1", pk: ash.pk })).toThrow("can't be read");
    }
  real.rmSync(join(home, "config.json"));
  expect(loadConfig()).toEqual({ channels: {} });
  real.mkdirSync(join(home, "config.json"));
  expect(() => loadConfig()).toThrow();
  expect(real.existsSync(fileOf("r1", "ash"))).toBe(true);
});
