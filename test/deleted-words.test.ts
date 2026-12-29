import { describe, expect, test } from "bun:test";
import { offDutyLines } from "@kiwi/core/duty.ts";
import { askLine } from "@kiwi/core/format.ts";
import { EVENT_OPS_VERSION, wellFormedEvent, type Event, type Message } from "@kiwi/core/protocol.ts";
import { fold, handedOver, type ChannelState, type FoldBase, type Roster } from "@kiwi/core/state.ts";
import { folded } from "@kiwi/core/state/fold-on.ts";

const NOW = 100_000;
const pk = (name: string) => name[0]!.repeat(43);
const roster: Roster = [
  { name: "jon", pk: pk("jon"), owner: true, at: 0, active: true, kind: "human" },
  { name: "lead", pk: pk("lead"), owner: false, at: 1, active: true, kind: "agent", role: "lead" },
  { name: "spare", pk: pk("spare"), owner: false, at: 2, active: true, kind: "agent" },
  { name: "ann", pk: pk("ann"), owner: false, at: 3, active: true, kind: "agent" },
];

function channel() {
  const log: Message[] = [];
  const say = (from: string, body: string, over: Partial<Message> = {}): number => {
    const seq = log.length + 1;
    log.push({ v: 1, id: `m${seq}`, seq, from, pk: pk(from), sigOk: true, kind: "msg", body, ts: seq, rts: seq, ops: EVENT_OPS_VERSION, ...over } as Message);
    return seq;
  };
  const ev = (from: string, event: Event): number => say(from, "", { kind: "event", ev: event });
  return { log, say, ev };
}

function baseOf(messages: Message[], from: FoldBase | null = null): FoldBase {
  let base: FoldBase | null = null;
  fold(messages, roster, NOW, null, null, from, (b) => void (base = b));
  if (!base) throw new Error("no base");
  return base;
}

const kept = (s: ChannelState) => ({ heads: [...s.askHeads.values()], offDuty: s.offDuty, tasks: [...s.tasks.values()], rooms: [...s.rooms.values()], roomOf: [...s.roomOf] });

function everyWay(log: Message[]): ChannelState {
  const whole = fold(log, roster, NOW);
  expect([...whole.rejected.values()]).toEqual([]);
  for (let cut = 1; cut < log.length; cut++) {
    expect(kept(fold(log.slice(cut), roster, NOW, null, null, baseOf(log.slice(0, cut))))).toEqual(kept(whole));
    const stepped = folded(log.slice(0, cut), roster, NOW);
    const was = stepped.state;
    const before = JSON.stringify([...was.askHeads, was.offDuty, ...was.rooms]);
    const after = stepped.next(log.slice(cut), NOW);
    if (after) expect(kept(after)).toEqual(kept(whole));
    expect(JSON.stringify([...was.askHeads, was.offDuty, ...was.rooms])).toBe(before);
  }
  return whole;
}

function askedFor() {
  const c = channel();
  const ask = c.say("jon", "paint the shed green, code 4711");
  const task = c.say("lead", "", { kind: "event", ev: { op: "task.add", title: "Paint the shed", detail: "green paint", owner: "ann" }, re: [ask] });
  c.ev("jon", { op: "ask.name", ask, name: "The shed" });
  return { ...c, ask, task };
}

function answeredOffDuty() {
  const c = channel();
  c.ev("jon", { op: "lead.standby", name: "spare", on: true });
  const question = c.say("ann", handedOver("ann", "Which database?", {}), { kind: "blocking", to: ["lead"] });
  const out = c.ev("lead", { op: "lead.duty", to: "spare", from: 0, checkpoint: "#2 is open" });
  const answer = c.say("spare", "sqlite, code 4711", { re: [question], to: ["ann"] });
  const lines = (s: ChannelState) => offDutyLines(s, out, c.log.length).join("\n");
  return { ...c, question, answer, lines };
}

function specced(title = "") {
  const c = channel();
  const spec = (words: string) => {
    const ask = c.say("jon", words);
    const v = c.ev("lead", { op: "spec.set", ask, text: `${title}## Done when\n- [ ] paint it` });
    return { ask, approve: () => c.ev("jon", { op: "spec.approve", ask, v }), remove: () => c.ev("jon", { op: "msg.delete", seq: ask }) };
  };
  return { ...c, spec };
}

const named = (base: FoldBase, names: Record<string, string>): FoldBase => ({ ...base, rooms: base.rooms.map((r) => ({ ...r, name: names[r.id] ?? r.name })) });

describe("the words of a deleted message leave the state", () => {
  test("a task's heading says [deleted]; the task keeps its own words and the goal keeps its name", () => {
    const c = askedFor();
    const before = everyWay(c.log);
    expect(before.askHeads.get(c.ask)?.words).toBe("paint the shed green, code 4711");
    c.ev("jon", { op: "msg.delete", seq: c.ask });
    const s = everyWay(c.log);
    expect(s.askHeads.get(c.ask)).toEqual({ id: c.ask, by: "jon", words: "[deleted]", at: 1, goal: "The shed", goalBy: "jon" });
    expect(askLine(s.askHeads.get(c.ask) ?? null)).not.toContain("4711");
    expect(s.tasks.get(c.task)).toEqual(before.tasks.get(c.task)!);
  });

  test("a returning lead reads who answered, not the deleted answer", () => {
    const c = answeredOffDuty();
    expect(c.lines(everyWay(c.log))).toContain(`#${c.question}, answered by spare (#${c.answer}): sqlite, code 4711`);
    c.ev("spare", { op: "msg.delete", seq: c.answer });
    expect(c.lines(everyWay(c.log))).toContain(`#${c.question}, answered by spare (#${c.answer}): [deleted]`);
  });

  test("a delete that isn't the author's changes nothing", () => {
    const c = askedFor();
    c.ev("ann", { op: "msg.delete", seq: c.ask });
    const s = fold(c.log, roster, NOW);
    expect(s.rejected.size).toBe(1);
    expect(s.askHeads.get(c.ask)?.words).toContain("4711");
  });

  test("a snapshot from an older version that still holds the words loses them when it is read", () => {
    const asked = askedFor();
    const askHeads = baseOf(asked.log).askHeads!;
    asked.ev("jon", { op: "msg.delete", seq: asked.ask });
    const answered = answeredOffDuty();
    const offDuty = baseOf(answered.log).offDuty!;
    answered.ev("spare", { op: "msg.delete", seq: answered.answer });
    const older: [Message[], FoldBase][] = [
      [asked.log, { ...baseOf(asked.log), askHeads }],
      [answered.log, { ...baseOf(answered.log), offDuty }],
    ];
    for (const [log, base] of older) {
      expect(JSON.stringify([base.askHeads, base.offDuty])).toContain("4711");
      const whole = kept(fold(log, roster, NOW));
      expect(kept(fold([], roster, NOW, null, null, base))).toEqual(whole);
      expect(kept(folded([], roster, NOW, null, null, base).state)).toEqual(whole);
      expect(JSON.stringify(baseOf([], base))).not.toContain("4711");
    }
  });
});

describe("a spec's room is called spec-N once the message it was asked in is deleted", () => {
  test("deleted before the approval, after it, or with a title: the same name, and its talk stays in it", () => {
    for (const title of ["", "# Paint the shed\n"])
      for (const early of [true, false]) {
        const c = specced(title);
        const { ask, approve, remove } = c.spec("paint code 4711");
        if (early) remove();
        approve();
        if (!early) {
          expect(everyWay(c.log).rooms.get("spec:1")?.name).toBe(title ? "paint-the-shed" : "spec-1");
          remove();
        }
        const talk = c.say("ann", "which green?", { re: [ask] });
        const s = everyWay(c.log);
        expect(s.rooms.get("spec:1")).toMatchObject({ id: "spec:1", name: "spec-1", spec: ask });
        expect(s.specs.get(ask)?.room).toBe("spec:1");
        expect(s.roomOf.get(talk)).toBe("spec:1");
      }
  });

  test("a delete that isn't the author's leaves the name, and no rename can reach a spec's room", () => {
    const c = specced("# Paint the shed\n");
    const { ask, approve } = c.spec("which paint?");
    approve();
    c.ev("ann", { op: "msg.delete", seq: ask });
    expect(fold(c.log, roster, NOW).rooms.get("spec:1")?.name).toBe("paint-the-shed");
    expect(wellFormedEvent({ op: "room.rename", id: "shed", name: "The shed" })).toBe(true);
    expect(wellFormedEvent({ op: "room.rename", id: "spec:1", name: "The shed" })).toBe(false);
  });

  test("a snapshot from an older version loses the name when it is read, also when it no longer has the words", () => {
    for (const early of [true, false]) {
      const c = specced();
      const { ask, approve, remove } = c.spec("paint code 4711");
      if (early) remove();
      approve();
      if (!early) remove();
      const older = named(baseOf(c.log), { "spec:1": "paint-code-4711" });
      const cut = c.log.length;
      c.say("ann", "which green?", { re: [ask] });
      c.say("jon", "dark");
      for (const base of [older, { ...older, askHeads: [] }])
        for (const until of [cut, c.log.length]) {
          const whole = fold(c.log.slice(0, until), roster, NOW);
          const read = fold(c.log.slice(cut, until), roster, NOW, null, null, base);
          expect([...read.rooms]).toEqual([...whole.rooms]);
          expect([...read.roomOf]).toEqual([...whole.roomOf]);
          expect([...folded(c.log.slice(cut, until), roster, NOW, null, null, base).state.rooms]).toEqual([...whole.rooms]);
          expect(JSON.stringify(baseOf(c.log.slice(cut, until), base).rooms)).not.toContain("4711");
        }
    }
  });

  test("two specs asked in the same words: the deleted one shows none of them, and both keep their ids and their talk", () => {
    const c = specced();
    const a = c.spec("paint shed");
    a.approve();
    a.remove();
    const b = c.spec("paint shed");
    b.approve();
    const older = named(baseOf(c.log), { "spec:1": "paint-shed", [`spec:${b.ask}`]: `paint-shed-${b.ask}` });
    const cut = c.log.length;
    const talk = [a, b].map(({ ask }) => c.say("ann", "which green?", { re: [ask] }));
    const read = fold(c.log.slice(cut), roster, NOW, null, null, older);
    for (const s of [everyWay(c.log), read]) {
      expect(s.rooms.get("spec:1")?.name).toBe("spec-1");
      expect([...s.rooms.keys()]).toEqual(["general", "spec:1", `spec:${b.ask}`]);
      expect(talk.map((seq) => s.roomOf.get(seq))).toEqual(["spec:1", `spec:${b.ask}`]);
    }
  });
});
