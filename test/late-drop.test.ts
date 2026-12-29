import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Message } from "@kiwi/core/protocol.ts";
import type { FoldBase } from "@kiwi/core/state.ts";
import { changeCache, noteUnopened, readBase, readCache, type CacheChange } from "../src/config/cache.ts";
import { identityDir } from "../src/config/identities.ts";

const ROOM = "room";

let home: string;
let was: string | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "kiwi-late-drop-"));
  was = process.env.KIWI_HOME;
  process.env.KIWI_HOME = home;
  mkdirSync(identityDir(ROOM), { recursive: true });
  writeFileSync(join(identityDir(ROOM), "wren.json"), "{}");
});

afterEach(() => {
  if (was === undefined) delete process.env.KIWI_HOME;
  else process.env.KIWI_HOME = was;
  rmSync(home, { recursive: true, force: true });
});

const row = (seq: number) => ({ seq, ts: seq, id: `m${seq}`, pk: "pk", body: `message ${seq}` }) as Message;
const rows = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => row(from + i));
const base = (n: number) => ({ n, rejected: [] }) as unknown as FoldBase;
const change = (c: CacheChange) => changeCache(ROOM, c);
const seqs = () => readCache(ROOM).map((m) => m.seq);

test("a gap in what one reader holds drops the base only if the saved history has it too", () => {
  change({ kind: "keepBase", base: base(7) });
  change({ kind: "merge", messages: rows(8, 9) });
  noteUnopened(ROOM, [[10, 1]], []);
  expect(change({ kind: "dropGapped", first: 11 })).toBe(false);
  expect(readBase(ROOM)?.n).toBe(7);
  expect(change({ kind: "dropGapped", first: 12 })).toBe(true);
  expect(readBase(ROOM)).toBeNull();
  expect(seqs()).toEqual([8, 9]);
});

test("rows that don't follow the base don't close the gap", () => {
  change({ kind: "keepBase", base: base(4) });
  change({ kind: "merge", messages: rows(8, 12) });
  expect(change({ kind: "dropGapped", first: 13 })).toBe(true);
  expect(readBase(ROOM)).toBeNull();
});
