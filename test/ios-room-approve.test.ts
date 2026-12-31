import { describe, expect, test } from "bun:test";

import type { SendOptions } from "@kiwi/core/client.ts";
import type { Event, Message } from "@kiwi/core/protocol.ts";

import type { ChannelIdentityView } from "../desktop/src/bridge.ts";
import type { Keyring } from "../desktop/src/keyring.ts";
import { Room, SentError } from "../ios/engine/room.ts";

const T0 = 1_760_000_000_000;
const TASK = 1;
const FIRST_ROUND = { card: "thread", on: { seen: null, round: 1, at: "a".repeat(40) }, at: 0 };
const REPLACED = `It was sent, but the channel refused it. T1 is now in round 2 at ${"b".repeat(40)}.`;
const wait = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
const people = [
  { name: "jow", pk: "pk-jow", owner: true, at: 0, active: true, kind: "human" },
  { name: "ann", pk: "pk-ann", owner: false, at: 0, active: true, kind: "agent" },
];

async function phone(confirmMs?: number) {
  const log: Message[] = [];
  let hear: (ev: unknown) => void = () => {};
  let holding = false;
  const held: Message[] = [];
  let before: (() => void) | null = null;
  let summary: () => Promise<unknown> = async () => null;
  const lines: string[] = [];

  const say = (from: string, more: Partial<Message>): number => {
    const seq = log.length + 1;
    const m: Message = { v: 1, id: `m${seq}`, seq, ts: T0 + seq * 1_000, rts: T0 + seq * 1_000, from, pk: `pk-${from}`, sig: "", sigOk: true, kind: "msg", body: "", ...more };
    log.push(m);
    if (holding) held.push(m);
    else hear({ _tag: "Message", message: m, row: null });
    return seq;
  };
  const event = (from: string, ev: Event): number => say(from, { kind: "event", ev });

  const keyring = {
    call: async (_code: string, op: string, ...args: unknown[]): Promise<unknown> => {
      if (op === "head") return 0;
      if (op === "members") return people;
      if (op !== "send") return null;
      before?.();
      before = null;
      const { kind = "msg", ev, to, task } = args[1] as SendOptions;
      if (kind === "done") await summary();
      return say("jow", { kind, body: args[0] as string, ...(ev ? { ev } : {}), ...(to ? { to } : {}), ...(task !== undefined ? { task } : {}) });
    },
    follow: (_code: string, _since: number, on: (ev: unknown) => void): (() => void) => {
      hear = on;
      return () => {};
    },
    presence: async () => null,
  } as unknown as Keyring;
  const seat = { code: "code", label: "jow", idName: "jow", name: "general", pk: "pk-jow", access: { ownerPk: "pk-jow" } } as unknown as ChannelIdentityView;
  const room = new Room(keyring, seat, {
    emit: () => {},
    lost: () => {},
    person: () => null,
    log: (line) => void lines.push(line),
    devices: () => {},
    ...(confirmMs !== undefined ? { confirmMs } : {}),
  });
  await room.start();
  event("ann", { op: "task.add", title: "Fix the tray", owner: "ann", review: "jow" });
  event("ann", { op: "task.update", task: TASK, state: "review", at: "a".repeat(40) });
  await wait(100);

  return {
    room,
    event,
    summaries: () => log.filter((m) => m.kind === "done"),
    approvals: () => log.filter((m) => m.ev?.op === "task.update" && m.ev.verdict === "approved"),
    lines,
    onSummary: (first: () => Promise<unknown>) => void (summary = first),
    busy: (count: number) => void Array.from({ length: count }, () => say("ann", { body: "still going" })),
    justBefore: (happens: () => void) => void (before = happens),
    hold: () => void (holding = true),
    release: () => {
      holding = false;
      for (const m of held.splice(0)) hear({ _tag: "Message", message: m, row: null });
    },
  };
}

describe("a phone says a task is closed only once its approval counts (T1450)", () => {
  test("an accepted approval is followed by one summary", async () => {
    const p = await phone();
    const seq = await p.room.approve(TASK, FIRST_ROUND);
    expect(p.approvals().map((m) => m.seq)).toEqual([seq]);
    expect(p.summaries()).toHaveLength(1);
    expect(p.summaries()[0]!.seq).toBeGreaterThan(seq);
    p.room.stop();
  });

  test("an approval of a round that was replaced a moment earlier is refused: no summary, and the phone says why", async () => {
    const p = await phone();
    p.justBefore(() => {
      p.event("ann", { op: "task.update", task: TASK, state: "doing" });
      p.event("ann", { op: "task.update", task: TASK, state: "review", at: "b".repeat(40) });
    });
    const refused = await p.room.approve(TASK, FIRST_ROUND).catch((e: unknown) => e);
    expect(String(refused)).toContain(REPLACED);
    await wait(150);
    expect(p.approvals()).toHaveLength(1);
    expect(p.summaries()).toEqual([]);
    p.room.stop();
  });

  test("the summary waits until the channel gives the approval back", async () => {
    const p = await phone();
    p.hold();
    const approving = p.room.approve(TASK, FIRST_ROUND);
    await wait(200);
    expect(p.approvals()).toHaveLength(1);
    expect(p.summaries()).toEqual([]);
    p.release();
    await approving;
    expect(p.summaries()).toHaveLength(1);
    p.room.stop();
  });

  test("with no confirmation in time the phone says so, and the summary still follows once it comes", async () => {
    const p = await phone(200);
    p.hold();
    const late = await p.room.approve(TASK, FIRST_ROUND).catch((e: unknown) => e);
    expect(late).toBeInstanceOf(SentError);
    expect(String(late)).toContain("hasn't confirmed it yet");
    expect(p.summaries()).toEqual([]);
    p.release();
    await wait(150);
    expect(p.summaries()).toHaveLength(1);
    p.room.stop();
  });

  test("an approval that a busy channel trims before the phone looks still gets its summary", async () => {
    const p = await phone(500);
    p.hold();
    const approving = p.room.approve(TASK, FIRST_ROUND);
    await wait(100);
    p.busy(1_900);
    p.release();
    await approving;
    expect(p.summaries()).toHaveLength(1);
    p.room.stop();
  });

  test("a refusal that a busy channel trims before the phone looks is still a refusal", async () => {
    const p = await phone(500);
    p.justBefore(() => {
      p.event("ann", { op: "task.update", task: TASK, state: "doing" });
      p.event("ann", { op: "task.update", task: TASK, state: "review", at: "b".repeat(40) });
    });
    p.hold();
    const approving = p.room.approve(TASK, FIRST_ROUND).catch((e: unknown) => e);
    await wait(100);
    p.busy(1_900);
    p.release();
    expect(String(await approving)).toContain(REPLACED);
    expect(p.summaries()).toEqual([]);
    p.room.stop();
  });

  test("a slow summary doesn't make a confirmed approval look unconfirmed", async () => {
    const p = await phone(200);
    p.onSummary(() => wait(400));
    await p.room.approve(TASK, FIRST_ROUND);
    expect(p.summaries()).toEqual([]);
    await wait(500);
    expect(p.summaries()).toHaveLength(1);
    p.room.stop();
  });

  test("a summary that doesn't go out leaves the approval standing, and the log says so", async () => {
    const p = await phone();
    p.onSummary(() => Promise.reject(new Error("the relay is away")));
    await p.room.approve(TASK, FIRST_ROUND);
    await wait(150);
    expect(p.lines).toEqual(["T1 is approved, but its summary didn't go out: the relay is away"]);
    p.room.stop();
  });

  test("two presses at once give one summary", async () => {
    const p = await phone();
    const both = await Promise.allSettled([p.room.approve(TASK, FIRST_ROUND), p.room.approve(TASK, FIRST_ROUND)]);
    expect(both.map((x) => x.status).sort()).toEqual(["fulfilled", "rejected"]);
    await wait(150);
    expect(p.summaries()).toHaveLength(1);
    p.room.stop();
  });
});
