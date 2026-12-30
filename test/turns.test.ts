import { describe, expect, test } from "bun:test";
import { PROTOCOL_VERSION, type Message } from "@kiwi/core/protocol.ts";
import { wellFormed } from "@kiwi/core/protocol-checks.ts";
import { turnsOf } from "@kiwi/core/turns.ts";

const turn = (seq: number, from: string, ev: Record<string, unknown>, sigOk = true): Message =>
  ({ v: PROTOCOL_VERSION, id: `m${seq}`, seq, from, kind: "event", body: "", ts: seq, sigOk, ev: { op: "turn", ...ev } }) as unknown as Message;

describe("turnsOf", () => {
  test("lists signed turn events in time order, with a null commit when none was recorded", () => {
    const messages = [
      turn(3, "fox", { session: "s2", at: 300, commit: "abcdef1", harness: "codex", model: "gpt-5" }),
      turn(1, "fox", { session: "s1", at: 100, ok: true, harness: "claude" }),
      turn(2, "owl", { session: "o1", at: 200 }),
      turn(4, "fox", { session: "forged", at: 150 }, false),
    ];
    expect(turnsOf(messages)).toEqual([
      { seq: 1, at: 100, seat: "fox", session: "s1", commit: null, ok: true, harness: "claude" },
      { seq: 2, at: 200, seat: "owl", session: "o1", commit: null },
      { seq: 3, at: 300, seat: "fox", session: "s2", commit: "abcdef1", harness: "codex", model: "gpt-5" },
    ]);
  });

  test("narrows to some seats and a time span", () => {
    const messages = [turn(1, "fox", { session: "a", at: 100 }), turn(2, "owl", { session: "b", at: 200 }), turn(3, "fox", { session: "c", at: 300 })];
    expect(turnsOf(messages, { seats: new Set(["fox"]), from: 150 }).map((t) => t.session)).toEqual(["c"]);
    expect(turnsOf(messages, { until: 250 }).map((t) => t.session)).toEqual(["a", "b"]);
  });

  test("a turn event takes a session id and a commit sha, nothing looser", () => {
    const base = { v: PROTOCOL_VERSION, id: "x", from: "fox", kind: "event", body: "", ts: 1 };
    expect(wellFormed({ ...base, ev: { op: "turn", session: "0199-ab.c:d", at: 5, commit: "0123abc", branch: "kiwi/t1", ok: false, harness: "claude", model: "opus" } })).toBe(true);
    expect(wellFormed({ ...base, ev: { op: "turn", session: "has space", at: 5 } })).toBe(false);
    expect(wellFormed({ ...base, ev: { op: "turn", session: "s", at: 5, commit: "HEAD" } })).toBe(false);
    expect(wellFormed({ ...base, ev: { op: "turn", session: "s", at: 0 } })).toBe(false);
    expect(wellFormed({ ...base, ev: { op: "turn", session: "s", at: 5, branch: "a b" } })).toBe(false);
  });
});
