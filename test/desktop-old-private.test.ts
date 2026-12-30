import { expect, test } from "bun:test";
import { oldPrivateArgs, readOldPrivate, readOldPrivateGone } from "../desktop/src/old-private.ts";

const MARK = "q8Jx2c0nQ7mZ4v1sT9yB3aKdE6fGhLpRwUoXiNtVbYM";

test("Settings reads the old private messages kiwi doctor lists, and anything else as no answer", () => {
  const garden = { channel: "garden", messages: 2, whole: null, first: 1_760_000_000_000, last: 1_762_000_000_000 };
  const left = { channel: null, messages: 3, whole: 120, first: null, last: null };
  const said = (copies: unknown[]) => JSON.stringify({ mark: MARK, copies, cleanup: "finished" });
  expect(readOldPrivate(said([garden, left]))).toEqual({ kind: "listed", mark: MARK, copies: [garden, left], cleanup: "finished" });
  const many = Array.from({ length: 201 }, () => garden);
  expect(readOldPrivate(said(many))).toEqual({ kind: "listed", mark: MARK, copies: many, cleanup: "finished" });
  for (const odd of [
    { channel: "x" },
    null,
    { ...garden, messages: -1 },
    { ...garden, whole: undefined },
    { ...garden, whole: 1 },
    { ...garden, last: 9_000_000_000_000_000 },
    { ...garden, first: "2025" },
    { ...garden, channel: 7 },
  ])
    expect(readOldPrivate(said([garden, odd]))).toEqual({ kind: "unlisted" });
  expect(readOldPrivate(JSON.stringify({ mark: MARK, copies: [], cleanup: "cut-off" }))).toEqual({ kind: "listed", mark: MARK, copies: [], cleanup: "cut-off" });
  expect(readOldPrivate(JSON.stringify({ findings: [] }))).toBeNull();
  expect(readOldPrivate("ok   version  0.27.3")).toBeNull();
});

test("Settings deletes only what it showed, and says only what kiwi told it", () => {
  expect(oldPrivateArgs(MARK)).toEqual(["doctor", "--old-private", "--delete", `--shown=${MARK}`, "--json"]);
  expect(["", "--fix", "a b", null, 7].map(oldPrivateArgs)).toEqual([null, null, null, null, null]);
  const gone = (said: unknown) => readOldPrivateGone(JSON.stringify(said));
  expect(gone({ deleted: true, left: false })).toBe("deleted");
  expect(gone({ deleted: false, unfinished: true })).toBe("clearing");
  expect(gone({ deleted: false, changed: true })).toBe("changed");
  expect(gone({ deleted: false, busy: true })).toBe("busy");
  expect([gone({ ok: false, error: "didn't answer in time" }), gone({ findings: [] }), readOldPrivateGone("")]).toEqual(["unknown", "unknown", "unknown"]);
});
