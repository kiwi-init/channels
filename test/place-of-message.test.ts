import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { knownOp, PROTOCOL_VERSION, type Message } from "@kiwi/core/protocol.ts";
import { fold, ownPlace, placeParent, type ChannelState, type Place } from "@kiwi/core/state.ts";
import { roster, stream, T0 } from "./fold-stream.ts";

const source = readFileSync(new URL("../packages/core/src/protocol.ts", import.meta.url), "utf8");
const ops = [...new Set([...source.matchAll(/case "([a-z]+(?:\.[a-z]+)*)"/g)].map((m) => m[1]!))].filter(knownOp);

const opened = (state: ChannelState, messages: readonly Message[], seq: number): Place => {
  const m = messages.find((x) => x.seq === seq)!;
  const parent = placeParent(m);
  const place = parent === undefined || !state.placeOf.has(parent) ? ownPlace(state, m) : opened(state, messages, parent);
  return place.kind === "task" && !state.tasks.has(place.task) ? { kind: "main" } : place;
};

function sameAsFolded(messages: readonly Message[], now: number): ChannelState {
  const state = fold([...messages], roster(), now);
  for (const [seq, place] of state.placeOf) {
    const known = place.kind === "task" && !state.tasks.has(place.task) ? { kind: "main" } : place;
    const m = messages.find((x) => x.seq === seq);
    expect({ seq, op: m?.ev?.op, kind: m?.kind, place: opened(state, messages, seq) }).toEqual<unknown>({ seq, op: m?.ev?.op, kind: m?.kind, place: known });
  }
  return state;
}

const say = (seq: number, more: object): Message =>
  ({ v: PROTOCOL_VERSION, id: `m${seq}`, from: "jow", pk: "o".repeat(43), kind: "msg", body: `message ${seq}`, ts: T0 + seq, rts: T0 + seq, seq, sigOk: true, ...more }) as Message;

test("a message opened on its own gets the place the fold gives it, for every event type", () => {
  expect(ops.length).toBeGreaterThan(50);
  const events = ops.map((op, i) => say(10 + i, { kind: "event", body: "", ev: { op, task: 1, ask: 2, seq: 3, name: "x", title: "x" } }));
  const messages = [
    say(1, { kind: "event", ev: { op: "task.add", title: "a task" } }),
    say(2, { kind: "ask", dm: true, to: ["win"] }),
    say(3, {}),
    ...events.filter((m) => !["task.delete", "specs.only.set"].includes(m.ev!.op)),
    ...events.filter((m) => ["task.delete", "specs.only.set"].includes(m.ev!.op)).map((m, i) => ({ ...m, seq: 200 + i, id: `late${i}` })),
  ];
  const state = sameAsFolded(messages.slice(0, -2), T0 + 1000);
  const placeOf = (op: string) => state.placeOf.get(messages.find((m) => m.seq >= 10 && m.ev?.op === op)!.seq);
  expect(placeOf("task.update")).toEqual({ kind: "task", task: 1 });
  expect(placeOf("ask.close")).toEqual({ kind: "dm", with: ["jow", "win"] });
  for (const op of ["task.wait", "task.steps", "lease.take", "ask.name"]) expect(placeOf(op)).toEqual({ kind: "main" });
  expect([...state.placeOf.keys()].filter((seq) => seq >= 10).length).toBeGreaterThan(45);
  sameAsFolded(messages, T0 + 1000);
});

test("and for every kind of chat message: in the main chat, a task, a direct thread, or under another one", () => {
  const messages: Message[] = [say(1, { kind: "event", ev: { op: "task.add", title: "a task" } })];
  for (const kind of ["msg", "ask", "blocking", "done", "status"])
    for (const more of [{}, { task: 1 }, { task: 99 }, { dm: true, to: ["win"] }, { dm: true, to: ["jow"] }, { dm: true, to: ["win", "ann"] }, { re: [1] }, { re: [500] }]) {
      const seq = messages.length + 1;
      messages.push(say(seq, { kind, ...more }), say(seq + 1, { kind, re: [seq] }));
    }
  sameAsFolded(messages, T0 + 1000);
});

test("and for whole channels", () => {
  for (let seed = 1; seed <= 8; seed++) {
    const { messages, times } = stream(seed, 140);
    sameAsFolded(messages, times.at(-1)!);
  }
});
