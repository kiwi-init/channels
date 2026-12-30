import { describe, expect, test } from "bun:test";
import { MAX_BODY_LENGTH, PROTOCOL_VERSION, type Event } from "@kiwi/core/protocol.ts";
import { malformationOf, wellFormed } from "@kiwi/core/protocol-checks.ts";

const base = { v: PROTOCOL_VERSION, id: "m1", from: "dev", body: "hi", kind: "msg", ts: 1_765_000_000_000 };
const event = (ev: Record<string, unknown>) => ({ ...base, body: "", kind: "event", ev });

const MALFORMED_EVENT: Record<Event["op"], Record<string, unknown>> = {
  hello: { op: "hello", role: "x".repeat(201) },
  "task.add": { op: "task.add" },
  "task.claim": { op: "task.claim" },
  "task.update": { op: "task.update" },
  "task.delete": { op: "task.delete" },
  card: { op: "card", model: "x".repeat(121) },
  claim: { op: "claim" },
  release: { op: "release", paths: [5] },
  "fact.set": { op: "fact.set" },
  "fact.del": { op: "fact.del" },
  "lease.take": { op: "lease.take" },
  "lease.free": { op: "lease.free" },
  "role.set": { op: "role.set" },
  "role.refuse": { op: "role.refuse" },
  "power.set": { op: "power.set" },
  "room.seal": { op: "room.seal" },
  "room.msg": { op: "room.msg" },
  "seat.reclaim": { op: "seat.reclaim" },
  "color.set": { op: "color.set" },
  "picture.set": { op: "picture.set" },
  "scope.set": { op: "scope.set" },
  "mode.set": { op: "mode.set" },
  "room.create": { op: "room.create" },
  "room.rename": { op: "room.rename" },
  "room.members": { op: "room.members" },
  "charter.set": { op: "charter.set" },
  "compact.propose": { op: "compact.propose" },
  compact: { op: "compact" },
  "repos.set": { op: "repos.set" },
  github: { op: "github" },
  "github.rules": { op: "github.rules" },
  "github.release": { op: "github.release" },
  "github.write.set": { op: "github.write.set" },
  "branch.prefix.set": { op: "branch.prefix.set" },
  "quiet.set": { op: "quiet.set" },
  "landing.set": { op: "landing.set" },
  "merges.set": { op: "merges.set" },
  "review.reset.set": { op: "review.reset.set" },
  "numbered.set": { op: "numbered.set" },
  "task.hold": { op: "task.hold" },
  "asks.tap.set": { op: "asks.tap.set" },
  "main.lead.set": { op: "main.lead.set" },
  "checkpoint.daily.set": { op: "checkpoint.daily.set" },
  "checkpoint.ask": { op: "checkpoint.ask" },
  "review.reset.waive": { op: "review.reset.waive" },
  "ask.name": { op: "ask.name" },
  "ask.close": { op: "ask.close" },
  "spec.set": { op: "spec.set" },
  "spec.approve": { op: "spec.approve" },
  "spec.ready": { op: "spec.ready" },
  "spec.unready": { op: "spec.unready" },
  "spec.result": { op: "spec.result" },
  "spec.delete": { op: "spec.delete" },
  "specs.only.set": { op: "specs.only.set" },
  "lead.standby": { op: "lead.standby" },
  "lead.duty": { op: "lead.duty" },
  devices: { op: "devices" },
  "task.first": { op: "task.first" },
  "task.nudge": { op: "task.nudge" },
  "task.wake": { op: "task.wake" },
  "task.snapshot": { op: "task.snapshot" },
  "task.wait": { op: "task.wait" },
  "task.wait.end": { op: "task.wait.end" },
  "task.landed": { op: "task.landed" },
  "task.steps": { op: "task.steps" },
  "hold.set": { op: "hold.set" },
  "voice.set": { op: "voice.set" },
  react: { op: "react" },
  "msg.edit": { op: "msg.edit" },
  "msg.delete": { op: "msg.delete" },
  "room.leave": { op: "room.leave" },
  "doc.open": { op: "doc.open" },
  turn: { op: "turn", session: "s1", at: 5, commit: "not-a-sha" },
  "member.gone": { op: "member.gone" },
  "member.back": { op: "member.back" },
  "nickname.set": { op: "nickname.set" },
};

const MALFORMED_CLAUSE: Record<string, Record<string, unknown>> = {
  "another protocol version": { ...base, v: 0 },
  "an id over 100 characters": { ...base, id: "x".repeat(101) },
  "a sender name over 64 characters": { ...base, from: "x".repeat(65) },
  "a body over the limit": { ...base, body: "x".repeat(MAX_BODY_LENGTH + 1) },
  "a kind Kiwi doesn't know": { ...base, kind: "nope" },
  "a time that isn't one": { ...base, ts: "soon" },
  "an ops version that isn't a number": { ...base, ops: "x" },
  "more than 50 people": { ...base, to: Array.from({ length: 51 }, () => "a") },
  "a bad re": { ...base, re: ["a"] },
  "a room that isn't a room id": { ...base, room: 5 },
  "a task that isn't a task number": { ...base, task: 0 },
  "a dm that isn't true": { ...base, dm: false },
  "a side that isn't true": { ...base, side: false },
  "a pick with no reply": { ...base, pick: true },
  "a block on an event": { ...event({ op: "hello" }), block: { th: "t1", id: "b1" } },
  "an esc that isn't true": { ...base, esc: false },
  "a handoff without esc": { ...base, handoff: {} },
  "options without esc": { ...base, choices: ["A", "B"] },
  "holds without esc": { ...base, holds: [] },
  "a decision kind without esc": { ...base, decision: "pick" },
  "an area without esc": { ...base, area: {} },
  "a step without holds": { ...base, esc: true, step: { why: "x" } },
  "a check without esc": { ...base, check: {} },
  "a step answer with no reply target": { ...base, stepReply: { done: true } },
  "a permission prompt without esc": { ...base, permission: {} },
  "a permission answer with no reply target": { ...base, perm: {} },
  "a permission close with no reply target": { ...base, settled: {} },
  "an event op that can't be read": event({ op: "Not An Op!" }),
  "an event message with no event": { ...base, kind: "event" },
};

const VALID: Record<string, Record<string, unknown>> = {
  "a message": base,
  "a reply": { ...base, re: [3], to: ["jon"] },
  "a task": event({ op: "task.add", title: "Fix the thing" }),
  "a hello": event({ op: "hello" }),
  "an op from a newer client": event({ op: "future.thing", x: 1 }),
  "a landing note of 500 characters": event({ op: "task.landed", task: 1, step: "s1", note: "x".repeat(500) }),
  "a body at the limit": { ...base, body: "x".repeat(MAX_BODY_LENGTH) },
};

describe("a malformed payload is refused before sending, by the same rule every client decodes with (#21618)", () => {
  test("every event op an agent can send, malformed, is refused with a reason", () => {
    for (const [op, ev] of Object.entries(MALFORMED_EVENT)) {
      const p = event(ev);
      expect({ op, refused: !wellFormed(p), why: malformationOf(p) !== null }).toEqual({ op, refused: true, why: true });
    }
  });

  test("every clause of the payload rule, broken alone, is refused with its own reason", () => {
    const reasons = new Set<string>();
    for (const [what, p] of Object.entries(MALFORMED_CLAUSE)) {
      const why = malformationOf(p);
      expect({ what, refused: !wellFormed(p), why: typeof why }).toEqual({ what, refused: true, why: "string" });
      if (why) reasons.add(why);
    }
    expect(reasons.size).toBe(Object.keys(MALFORMED_CLAUSE).length);
  });

  test("wellFormed is false exactly when a reason is given, on the whole sweep and on valid payloads", () => {
    const all = [...Object.values(MALFORMED_EVENT).map(event), ...Object.values(MALFORMED_CLAUSE), ...Object.values(VALID), null, "text", 5];
    for (const p of all) expect(wellFormed(p)).toBe(malformationOf(p) === null);
    for (const [what, p] of Object.entries(VALID)) expect({ what, why: malformationOf(p) }).toEqual({ what, why: null });
  });

  test("a text over its limit names the limit and the length; other faults say what is wrong", () => {
    expect(malformationOf(event({ op: "task.landed", task: 1, step: "s1", note: "x".repeat(582) }))).toBe("a landing note is at most 500 characters; this one is 582");
    expect(malformationOf(event({ op: "task.add", title: "x".repeat(501) }))).toBe("a task title is at most 500 characters; this one is 501");
    expect(malformationOf({ ...base, body: "x".repeat(MAX_BODY_LENGTH + 2) })).toBe(`a message is at most ${MAX_BODY_LENGTH} characters; this one is ${MAX_BODY_LENGTH + 2}`);
    expect(malformationOf(event({ op: "hello", role: "x".repeat(201) }))).toBe("the role of a hello event is at most 200 characters; this one is 201");
    expect(malformationOf(event({ op: "task.landed", task: 1, step: "s1", note: "two\nlines" }))).toBe("a landing note is one line, with no line breaks");
    expect(malformationOf(event({ op: "task.add" }))).toBe("a task.add event is malformed");
    expect(malformationOf({ ...base, re: ["a"] })).toBe("it answers at most 20 messages, by number");
    expect(malformationOf({ ...base, esc: true, step: { why: "x" } })).toContain("a step needs what it holds");
  });
});
