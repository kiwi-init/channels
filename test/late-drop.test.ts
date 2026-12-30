import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Message } from "@kiwi/core/protocol.ts";
import type { FoldBase } from "@kiwi/core/state.ts";
import { cachePath, changeCache, clearOutgrown, forgetCache, loadCache, readBase, readCache, type CacheChange, savePiece, type Piece, type Unopened, type Writer } from "../src/config/cache.ts";
import { identityDir } from "../src/config/identities.ts";

const noteUnopened = (roomId: string, waiting: Unopened, settled: readonly number[], by?: Writer) => savePiece(roomId, { rows: [], over: false, waiting, settled, skipped: [] }, by);

const ROOM = "room";
const STRANGER = "wren isn't a member";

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
const base = (n: number, why?: string) => ({ n, rejected: why ? [[1, why]] : [] }) as unknown as FoldBase;
const change = (c: CacheChange) => changeCache(ROOM, c);
const dropsAt = (first: number) => {
  expect(change({ kind: "dropGapped", first })).toBe(true);
  return readBase(ROOM) === null;
};
const seqs = () => readCache(ROOM).map((m) => m.seq);
const callsWrenAStranger = (b: FoldBase) => b.rejected.some(([, why]) => why === STRANGER);

test("a late drop of a wrong base leaves the good one another reader put there, also under the same number", () => {
  change({ kind: "keepBase", base: base(9, STRANGER) });
  expect(change({ kind: "dropWrong", wrong: callsWrenAStranger })).toBe(true);
  expect(readBase(ROOM)).toBeNull();
  change({ kind: "keepBase", base: base(9) });
  expect(change({ kind: "dropWrong", wrong: callsWrenAStranger })).toBe(false);
  expect(readBase(ROOM)?.n).toBe(9);
});

test("a gap in what one reader holds drops the base only if the saved history has it too", () => {
  change({ kind: "keepBase", base: base(7) });
  change({ kind: "merge", messages: rows(8, 9) });
  noteUnopened(ROOM, [[10, 1]], []);
  expect(dropsAt(11)).toBe(false);
  expect(readBase(ROOM)?.n).toBe(7);
  expect(dropsAt(12)).toBe(true);
  expect(readBase(ROOM)).toBeNull();
  expect(seqs()).toEqual([8, 9]);
});

const save = (piece: Partial<Piece>) => savePiece(ROOM, { rows: [], over: false, waiting: [], settled: [], skipped: [], ...piece });

test("a hole in the middle of the saved history is a gap too, also when what follows it waits for a key", () => {
  for (const past of [() => save({ waiting: [[12, 1]] }), () => save({ rows: [row(12)] })]) {
    change({ kind: "keepBase", base: base(7) });
    change({ kind: "merge", messages: [row(8)] });
    past();
    expect(dropsAt(13)).toBe(true);
    expect(readBase(ROOM)).toBeNull();
    forgetCache(ROOM);
  }
});

test("a page whose saving stopped halfway is finished whole by the next reader", () => {
  change({ kind: "keepBase", base: base(7) });
  change({ kind: "merge", messages: [row(8)] });
  const piece = { n: 7, mark: "", rows: rows(9, 10), over: false, waiting: [[12, 1]], settled: [], skipped: [11] };
  writeFileSync(`${cachePath(ROOM)}.unopened`, JSON.stringify([[12, 1]]));
  writeFileSync(`${cachePath(ROOM)}.piece`, JSON.stringify(piece));
  const { log, unopened } = loadCache(ROOM);
  expect(log.map((m) => m.seq)).toEqual([8, 9, 10]);
  expect(unopened).toEqual([[12, 1]]);
  expect(existsSync(`${cachePath(ROOM)}.piece`)).toBe(false);
  expect(dropsAt(13)).toBe(false);
  expect(readBase(ROOM)?.n).toBe(7);
});

test("a begun page of another base, or a damaged one, is thrown away", () => {
  change({ kind: "keepBase", base: base(7) });
  const piece = { n: 5, mark: "", rows: rows(6, 9), over: false, waiting: [], settled: [], skipped: [] };
  for (const text of [JSON.stringify(piece), JSON.stringify(piece).slice(0, 20)]) {
    writeFileSync(`${cachePath(ROOM)}.piece`, text);
    expect(loadCache(ROOM).log).toEqual([]);
    expect(existsSync(`${cachePath(ROOM)}.piece`)).toBe(false);
  }
});

test("a number skipped on purpose is no gap, but only with the base it was noted with", () => {
  change({ kind: "keepBase", base: base(7) });
  save({ rows: [row(8), row(10)], skipped: [9] });
  expect(dropsAt(11)).toBe(false);
  save({ rows: [row(11), row(13)], skipped: [12] });
  change({ kind: "trim", base: base(10) });
  expect(dropsAt(14)).toBe(false);
  const left = readFileSync(`${cachePath(ROOM)}.skipped`, "utf8");
  forgetCache(ROOM);
  expect(existsSync(`${cachePath(ROOM)}.skipped`)).toBe(false);
  writeFileSync(`${cachePath(ROOM)}.skipped`, left);
  change({ kind: "keepBase", base: base(11) });
  save({ rows: [row(13)] });
  expect(dropsAt(14)).toBe(true);
});

test("a note that can't be read means the base stays", () => {
  change({ kind: "keepBase", base: base(7) });
  change({ kind: "merge", messages: [row(8)] });
  writeFileSync(`${cachePath(ROOM)}.unopened`, "[[9");
  expect(change({ kind: "dropGapped", first: 10 })).toBe(false);
  expect(readBase(ROOM)?.n).toBe(7);
});

test("rows that don't follow the base don't close the gap", () => {
  change({ kind: "keepBase", base: base(4) });
  change({ kind: "merge", messages: rows(8, 12) });
  expect(dropsAt(13)).toBe(true);
  expect(readBase(ROOM)).toBeNull();
});

function whileUnreadable<T>(run: () => T): T {
  const file = `${cachePath(ROOM)}.base`;
  renameSync(file, `${file}.kept`);
  mkdirSync(file);
  try {
    return run();
  } finally {
    if (existsSync(file)) {
      rmSync(file, { recursive: true });
      renameSync(`${file}.kept`, file);
    }
  }
}

test("nothing changes while the base is there but can't be read", () => {
  change({ kind: "keepBase", base: base(9) });
  change({ kind: "merge", messages: rows(10, 11) });
  const changes: CacheChange[] = [
    { kind: "replay", head: 6, messages: rows(1, 6) },
    { kind: "merge", messages: rows(3, 6) },
    { kind: "trim", base: base(4) },
    { kind: "keepBase", base: base(4) },
    { kind: "dropGapped", first: 20 },
    { kind: "dropWrong", wrong: () => true },
  ];
  for (const c of changes) {
    expect(whileUnreadable(() => change(c))).toBe(false);
    expect(readBase(ROOM)).toEqual(base(9));
    expect(seqs()).toEqual([10, 11]);
  }
});

test("a base that can't be read isn't cleared, and leaving sets it aside", () => {
  change({ kind: "keepBase", base: base(9) });
  change({ kind: "merge", messages: [{ ...row(10), newer: { op: "task.add" } } as unknown as Message] });
  expect(whileUnreadable(() => clearOutgrown(ROOM))).toBeNull();
  expect(readBase(ROOM)?.n).toBe(9);
  expect(whileUnreadable(() => forgetCache(ROOM))).toBe(true);
  expect(readdirSync(join(home, "cache"))).toContain(`${ROOM}.jsonl.base.aside`);
});

test("a torn base still counts as none, so the history can be written again", () => {
  change({ kind: "keepBase", base: base(9) });
  writeFileSync(`${cachePath(ROOM)}.base`, readFileSync(`${cachePath(ROOM)}.base`, "utf8").slice(0, 5));
  expect(change({ kind: "replay", head: 6, messages: rows(1, 6) })).toBe(true);
  expect(loadCache(ROOM)).toMatchObject({ base: null, aside: false });
  expect(seqs()).toEqual([1, 2, 3, 4, 5, 6]);
});
