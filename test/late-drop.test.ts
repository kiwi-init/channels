import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Message } from "@kiwi/core/protocol.ts";
import type { FoldBase } from "@kiwi/core/state.ts";
import {
  cachePath,
  changeCache,
  clearOutgrown,
  fileRecordMemory,
  forgetCache,
  loadCache,
  readBase,
  readCache,
  readUnopened,
  savePiece,
  type CacheChange,
  type Piece,
  type Unopened,
  type Writer,
} from "../src/config/cache.ts";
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
  writeFileSync(join(identityDir(ROOM), "wren.json"), JSON.stringify({ name: "wren" }));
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

const asFolder = (end: string, run: () => void) => {
  const file = `${cachePath(ROOM)}${end}`;
  const kept = existsSync(file);
  if (kept) renameSync(file, `${file}.kept`);
  mkdirSync(file);
  try {
    run();
  } finally {
    rmSync(file, { recursive: true });
    if (kept) renameSync(`${file}.kept`, file);
  }
};

test("a page is saved in this order: new notes, skipped numbers, messages, and settled notes go last", () => {
  change({ kind: "keepBase", base: base(7) });
  save({ rows: [row(8)], waiting: [[9, 1]] });
  const onDisk = (): { notes: Unopened | null; skipped: boolean; rows: number[] } => ({ notes: readUnopened(ROOM), skipped: existsSync(`${cachePath(ROOM)}.skipped`), rows: seqs() });
  let before: unknown;
  const stops = {
    ...row(10),
    toJSON: () => {
      before = onDisk();
      throw new Error("the disk is full");
    },
  };
  const page = { waiting: [[12, 1]] as const, skipped: [11], settled: [9] };
  expect(() => save({ ...page, over: true, rows: [row(9), stops as Message] })).toThrow("the disk is full");
  const kept: ReturnType<typeof onDisk> = {
    notes: [
      [9, 1],
      [12, 1],
    ],
    skipped: true,
    rows: [8],
  };
  expect(before).toEqual(kept);
  expect(onDisk()).toEqual(kept);
  save({ ...page, over: true, rows: rows(9, 10) });
  expect(onDisk()).toEqual({ notes: [[12, 1]], skipped: true, rows: [8, 9, 10] });
  expect(dropsAt(13)).toBe(false);
});

test("a message whose line was cut off by a full disk is saved when it is fetched again", () => {
  change({ kind: "keepBase", base: base(7) });
  save({ rows: [row(8)] });
  appendFileSync(cachePath(ROOM), JSON.stringify(row(9)).slice(0, 12));
  save({ rows: rows(9, 10) });
  expect(seqs()).toEqual([8, 9, 10]);
});

test("a stop between the base moving on and the skipped numbers after it loses none", () => {
  change({ kind: "keepBase", base: base(7) });
  save({ rows: [row(8), row(10)], skipped: [9] });
  const file = `${cachePath(ROOM)}.skipped`;
  const was = readFileSync(file, "utf8");
  change({ kind: "trim", base: base(8) });
  writeFileSync(file, was);
  expect(dropsAt(11)).toBe(false);
  expect(readBase(ROOM)?.n).toBe(8);
});

test("while the skipped numbers can't be read or saved, messages are saved and a drop goes ahead, private parts set aside", () => {
  change({ kind: "keepBase", base: { ...base(7), secret: ["private"] } as unknown as FoldBase });
  save({ rows: [row(8), row(10)], skipped: [9] });
  asFolder(".skipped", () => {
    expect(save({ rows: [row(11)], waiting: [[13, 1]], skipped: [12] })).toEqual({ kind: "noted", covered: [] });
    expect(readUnopened(ROOM)).toEqual([[13, 1]]);
    expect(dropsAt(14)).toBe(true);
    expect(readdirSync(join(home, "cache"))).toContain(`${ROOM}.jsonl.base.aside`);
    save({ rows: [row(14)] });
    expect(seqs()).toEqual([8, 10, 11, 14]);
    expect(change({ kind: "keepBase", base: base(8) })).toBe(true);
    expect(change({ kind: "trim", base: base(10) })).toBe(true);
    expect(readBase(ROOM)?.n).toBe(10);
    expect(seqs()).toEqual([11, 14]);
    expect(readdirSync(join(home, "cache")).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    expect(forgetCache(ROOM)).toBe(true);
    expect(existsSync(cachePath(ROOM))).toBe(false);
  });
});

test("a number skipped on purpose is no gap, with the base it was noted with or a later one", () => {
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
  change({ kind: "keepBase", base: base(6) });
  save({ rows: [...rows(7, 11), row(13)] });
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

test("an answer that comes after a leave is not kept beside a key file that can't be read", () => {
  const record = { name: "wren", pk: "pk" } as unknown as Parameters<typeof fileRecordMemory.set>[2];
  const kept = () => {
    fileRecordMemory.set(ROOM, "pk", record);
    return fileRecordMemory.get(ROOM, "pk") !== null;
  };
  writeFileSync(join(identityDir(ROOM), "wren.json"), "{");
  expect(kept()).toBe(false);
  writeFileSync(join(identityDir(ROOM), "finch.json"), JSON.stringify({ name: "finch" }));
  expect(kept()).toBe(true);
});
