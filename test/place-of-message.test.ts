import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { PROTOCOL_VERSION, type Message } from "@kiwi/core/protocol.ts";
import { knownOp } from "@kiwi/core/protocol-checks.ts";
import { fold, ownPlace, placeParent, type ChannelState, type Place } from "@kiwi/core/state.ts";
import { filedIn } from "@kiwi/core/state/places.ts";
import { whereabouts, type Whereabouts } from "@kiwi/core/state/where-is.ts";
import { roster, stream, T0 } from "./fold-stream.ts";

const source = readFileSync(new URL("../packages/core/src/protocol-checks.ts", import.meta.url), "utf8");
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

function walked(state: ChannelState, seq: number, stored: readonly Message[]): { at: Whereabouts | null; read: number[] } {
  const read: number[] = [];
  const walk = whereabouts(filedIn(state, undefined), seq);
  let step = walk.next();
  while (!step.done) {
    read.push(step.value);
    step = walk.next(stored.find((m) => m.seq === step.value) ?? null);
  }
  return { at: step.value, read };
}

test("a parent missing inside the kept range is looked up, and is never agreement", () => {
  const messages = [say(1, {}), say(11, { re: [10] }), say(12, { re: [11] }), say(13, { re: [1] })];
  const state = fold(messages, roster(), T0 + 1000);
  for (const seq of [11, 12]) {
    expect(walked(state, seq, messages)).toMatchObject({ at: null, read: expect.arrayContaining([10]) });
    expect(walked(state, seq, [...messages, say(10, { room: "design" })]).at).toMatchObject({ room: "design", agrees: false });
    expect(walked(state, seq, [...messages, say(10, { dm: true, to: ["win"] })]).at).toMatchObject({ place: { kind: "dm" }, agrees: false });
    expect(walked(state, seq, [...messages, say(10, {})]).at).toMatchObject({ place: { kind: "main" }, agrees: true });
  }
  expect(walked(state, 13, [])).toMatchObject({ at: { agrees: true }, read: [] });
});

test("a kept event without a known room is opened, and the room it names counts", () => {
  const messages = [say(1, {}), say(2, { kind: "event", ev: { op: "task.wait", task: 1, reason: "x" } }), say(3, { kind: "event", ev: { op: "task.wait", task: 1, reason: "y" }, room: "design" })];
  const state = fold(messages, roster(), T0 + 1000);
  expect(walked(state, 2, messages)).toMatchObject({ at: { room: undefined, place: { kind: "main" }, agrees: true }, read: [2] });
  expect(walked(state, 3, messages)).toMatchObject({ at: { room: "design", place: { kind: "main" } }, read: [3] });
  expect(walked(state, 2, []).at).toBeNull();
});

test("a message in a spec's room agrees with a request found in the main chat, and belongs to that room", () => {
  const messages = [
    say(1, { body: "can we get a list?" }),
    say(2, { kind: "event", ev: { op: "spec.set", ask: 1, text: "# A list\n\n## Done when\n- [ ] it is there" } }),
    say(3, { kind: "event", ev: { op: "spec.approve", ask: 1, v: 2 } }),
    say(4, { re: [1] }),
    say(5, { kind: "event", ev: { op: "task.add", title: "a task" }, re: [1] }),
    say(6, { task: 5 }),
    say(7, { re: [6] }),
  ];
  const state = fold(messages, roster(), T0 + 1000);
  expect([4, 6, 7].map((seq) => state.roomOf.get(seq))).toEqual(["spec:1", "spec:1", "spec:1"]);
  const recent = <T>(m: ReadonlyMap<number, T>) => new Map([...m].filter(([seq]) => seq === 4 || seq === 7));
  const saved = { ...state, placeOf: recent(state.placeOf), roomOf: recent(state.roomOf), threadOf: recent(state.threadOf) } as ChannelState;
  for (const known of [state, saved])
    for (const [seq, place] of [
      [1, { kind: "main" }],
      [4, { kind: "main" }],
      [6, { kind: "task", task: 5 }],
      [7, { kind: "task", task: 5 }],
    ] as const)
      expect({ seq, at: walked(known, seq, messages).at }).toMatchObject({ seq, at: { room: "spec:1", lands: "spec:1", place, agrees: true } });
  const wrong = { ...saved, placeOf: new Map([[4, { kind: "main" }]]) } as unknown as ChannelState;
  expect(walked(wrong, 4, [say(1, { room: "design" }), ...messages.slice(1)]).at).toMatchObject({ room: "design", agrees: false });
});

test("a kept message agrees with what is found, in whole channels and in ones saved in the middle", () => {
  for (let seed = 1; seed <= 8; seed++) {
    const { messages, times } = stream(seed, 140);
    const whole = fold([...messages], roster(), times.at(-1)!);
    const cut = 70;
    const recent = <T>(m: ReadonlyMap<number, T>) => new Map([...m].filter(([seq]) => seq > cut));
    const saved = { ...whole, placeOf: recent(whole.placeOf), roomOf: recent(whole.roomOf), threadOf: recent(whole.threadOf) } as ChannelState;
    const known = (seq: number) => messages.some((m) => m.seq === seq);
    for (const state of [whole, saved])
      for (const m of messages.filter((x) => state.placeOf.has(x.seq) && x.kind !== "event" && (x.re ?? []).every(known))) {
        const { at } = walked(state, m.seq, messages);
        if (at) expect({ seed, seq: m.seq, agrees: at.agrees }).toEqual({ seed, seq: m.seq, agrees: true });
      }
  }
});
