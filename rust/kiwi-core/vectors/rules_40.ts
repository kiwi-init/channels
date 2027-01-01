import { writeFileSync } from "node:fs";
import { join } from "node:path";

const T = 1_800_000_000_000;

type Raw = Record<string, unknown> & { seq: number; from: string };

interface Landing {
  seq: number;
  refused?: string;
  ask?: number;
  goal?: string;
}

interface Case {
  name: string;
  messages: Raw[];
  lands: Landing[];
}

const seat = (name: string, kind: "human" | "agent", more: object = {}) => ({ name, pk: `pk-${name}`, owner: false, at: T, active: true, kind, ...more });
const roster = [
  seat("jow", "human", { owner: true }),
  seat("ana", "human", { sponsor: { user: "u-ana", name: "Ana", handle: "ana" } }),
  seat("ana-phone", "human", { sponsor: { user: "u-ana", name: "Ana", handle: "ana" } }),
  seat("rui", "human"),
  seat("lead", "agent", { role: "lead" }),
  seat("dev", "agent"),
];

const raw = (seq: number, from: string, more: object): Raw => ({ v: 1, id: `m${seq}`, seq, from, pk: `pk-${from}`, sigOk: true, ts: T + seq * 1000, rts: T + seq * 1000, ops: 37, ...more });
const say = (seq: number, from: string, more: object = {}) => raw(seq, from, { kind: "msg", body: `words ${seq}`, ...more });
const ev = (seq: number, from: string, e: object, more: object = {}) => raw(seq, from, { kind: "event", body: "", ev: e, ...more });
const early = (list: Raw[]): Raw[] => [...list, say(6000, "dev"), say(11_500, "dev")];

const nobody = (seq: number) => `#${seq} isn't a person's message that a spec is written for`;
const judges = "only the person who asked, the owner or a person who answers decisions approves a spec or judges what it delivered";

const cases: Case[] = [
  {
    name: "a spec for an old request nobody used",
    messages: [
      ...early([say(1, "ana"), say(2, "dev"), say(3, "rui", { kind: "ask", choices: ["a", "b"] }), say(4, "ana-phone")]),
      ev(12_001, "lead", { op: "spec.set", ask: 1, text: "- [ ] one" }),
      ev(12_002, "lead", { op: "spec.set", ask: 2, text: "- [ ] two" }),
      ev(12_003, "lead", { op: "spec.set", ask: 3, text: "- [ ] three" }),
      ev(12_004, "lead", { op: "spec.set", ask: 4, text: "- [ ] four" }),
      ev(12_005, "rui", { op: "spec.approve", ask: 1, v: 12_001 }),
      ev(12_006, "ana-phone", { op: "spec.approve", ask: 1, v: 12_001 }),
      ev(12_007, "rui", { op: "spec.approve", ask: 3, v: 12_003 }),
      ev(12_008, "ana", { op: "spec.approve", ask: 4, v: 12_004 }),
    ],
    lands: [{ seq: 12_001 }, { seq: 12_002, refused: nobody(2) }, { seq: 12_003 }, { seq: 12_004 }, { seq: 12_005, refused: judges }, { seq: 12_006 }, { seq: 12_007 }, { seq: 12_008 }],
  },
  {
    name: "a task under an old request nobody used, also through a reply",
    messages: [
      ...early([say(1, "ana"), say(2, "dev", { re: [1] }), say(3, "dev"), say(4, "ana"), say(5, "ana", { re: [4] })]),
      ev(12_001, "lead", { op: "task.add", title: "under the request" }, { re: [1] }),
      ev(12_002, "lead", { op: "task.add", title: "under a reply to it" }, { re: [2] }),
      ev(12_003, "lead", { op: "task.add", title: "under an agent's message" }, { re: [3] }),
      ev(12_004, "jow", { op: "task.add", title: "a person under an old request" }, { re: [5] }),
      ev(12_005, "jow", { op: "task.add", title: "a person under nothing" }, { re: [3] }),
    ],
    lands: [{ seq: 12_001, ask: 1 }, { seq: 12_002, ask: 1 }, { seq: 12_003 }, { seq: 12_004, ask: 4 }, { seq: 12_005, ask: 12_005 }],
  },
  {
    name: "a goal named for an old request nobody used, and one named early",
    messages: [
      ...early([say(1, "ana"), say(2, "rui"), ev(3, "lead", { op: "ask.name", ask: 2, name: "early" }), say(4, "ana"), ev(5, "lead", { op: "msg.delete", seq: 4 }), say(6, "ana"), ev(7, "ana", { op: "msg.delete", seq: 6 })]),
      ev(12_001, "ana", { op: "ask.name", ask: 1, name: "later" }),
      ev(12_002, "rui", { op: "ask.name", ask: 1, name: "not mine" }),
      ev(12_003, "lead", { op: "ask.name", ask: 2, name: null }),
      ev(12_004, "lead", { op: "ask.name", ask: 6, name: "of a deleted one" }),
    ],
    lands: [
      { seq: 12_001, ask: 1, goal: "later" },
      { seq: 12_002, refused: "only the lead, the owner or the person who asked names a goal" },
      { seq: 12_003 },
      { seq: 12_004, ask: 6, goal: "of a deleted one" },
    ],
  },
];

writeFileSync(join(import.meta.dir, "rules_40.json"), `${JSON.stringify({ now: T + 20_000_000, roster, cases })}\n`);
