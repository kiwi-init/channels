import { expect, test } from "bun:test";
import { oldPrivateArgs, readOldPrivate, readOldPrivateGone } from "../desktop/src/old-private.ts";

const MARK = "q8Jx2c0nQ7mZ4v1sT9yB3aKdE6fGhLpRwUoXiNtVbYM";

test("Settings reads the old private messages kiwi doctor lists, and anything else as no answer", () => {
  const garden = { channel: "garden", messages: 2, first: 1_760_000_000_000, last: 1_762_000_000_000 };
  const left = { channel: null, messages: 0, first: null, last: null };
  const said = (copies: unknown[]) => JSON.stringify({ mark: MARK, copies });
  expect(readOldPrivate(said([garden, left]))).toEqual({ mark: MARK, copies: [garden, left] });
  expect(readOldPrivate(said([garden, { channel: "x" }, null, { ...garden, messages: -1 }]))?.copies).toEqual([garden]);
  expect(readOldPrivate(JSON.stringify({ findings: [] }))).toBeNull();
  expect(readOldPrivate("ok   version  0.27.3")).toBeNull();
});

test("Settings deletes only what it showed, and believes only a plain yes", () => {
  expect(oldPrivateArgs(MARK)).toEqual(["doctor", "--old-private", "--delete", `--shown=${MARK}`, "--json"]);
  expect(["", "--fix", "a b", null, 7].map(oldPrivateArgs)).toEqual([null, null, null, null, null]);
  expect(readOldPrivateGone(JSON.stringify({ deleted: true }))).toBe(true);
  expect([JSON.stringify({ ok: false, error: "look again" }), JSON.stringify({ findings: [] }), ""].map(readOldPrivateGone)).toEqual([false, false, false]);
});
