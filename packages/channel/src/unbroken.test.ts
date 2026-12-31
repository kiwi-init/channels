import { expect, test } from "bun:test";
import { PROTOCOL_VERSION, type Message } from "@kiwi/core/protocol.ts";
import { unbrokenFrom } from "./unbroken.ts";

const all = (...seqs: number[]): Message[] => seqs.map((seq) => ({ v: PROTOCOL_VERSION, id: `id-${seq}`, from: "atlas", kind: "msg", body: "", ts: seq, seq, sigOk: true }));

test("the history hangs together back to the last gap, and a message that can't be opened is no gap", () => {
  expect(unbrokenFrom(all(1, 2, 3), [], null)).toBe(1);
  expect(unbrokenFrom(all(1, 2, 8, 9), [], null)).toBe(8);
  expect(unbrokenFrom(all(7, 9), [8], null)).toBe(7);
  expect(unbrokenFrom([], [4], null)).toBe(Infinity);
});

test("what was trimmed counts only where the window follows it and holds no gap itself", () => {
  expect(unbrokenFrom(all(8, 9), [], { from: 2, upTo: 7 })).toBe(2);
  expect(unbrokenFrom(all(8, 9), [], { from: 2, upTo: 6 })).toBe(8);
  expect(unbrokenFrom(all(8, 11, 12), [], { from: 2, upTo: 7 })).toBe(11);
  expect(unbrokenFrom(all(8, 9), [], { from: 9, upTo: 7 })).toBe(8);
});
