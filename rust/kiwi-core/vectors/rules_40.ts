import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Message } from "../../../packages/core/src/protocol.ts";
import { publicBoard } from "../../../packages/core/src/public-base.ts";
import { fold, handedOver, type FoldBase, type Roster } from "../../../packages/core/src/state.ts";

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
  firstSaved: number;
  messages: Raw[];
  lands: Landing[];
  prs?: [task: number, pr: number | null][];
  open?: [task: number, state: string, cancelled: boolean][];
  rooms?: [seq: number, room: string][];
  kept?: [spec: number, text: string][];
  titles?: [task: number, title: string, words: string | null][];
  texts?: (string | null)[];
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
const onDay = (day: number, m: Raw): Raw => ({ ...m, ts: T + day * 86_400_000 + m.seq * 1000, rts: T + day * 86_400_000 + m.seq * 1000 });
const merged = (number: number, more: object = {}) => ({ op: "github", items: [{ event: "pull_request", repo: "o/r", number, state: "closed", merged: true, at: T, ...more }] });
const prefix = (to: string | null) => ({ op: "branch.prefix.set", prefix: to });
const task = (title: string) => ({ op: "task.add", title });
const early = (list: Raw[]): Raw[] => [...list, say(6000, "dev"), say(11_500, "dev")];

const nobody = (seq: number) => `#${seq} isn't a person's message that a spec is written for`;
const judges = "only the person who asked, the owner or a person who answers decisions approves a spec or judges what it delivered";

const cases: Case[] = [
  {
    name: "a spec for an old request nobody used",
    firstSaved: 11_500,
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
    firstSaved: 11_500,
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
    firstSaved: 11_500,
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
  {
    name: "closing an old question that was answered",
    firstSaved: 11_500,
    messages: [
      ...early([say(1, "dev", { kind: "ask", to: ["jow"] }), say(2, "jow", { re: [1] }), say(3, "dev"), say(4, "lead", { kind: "ask", to: ["jow"] }), say(5, "rui")]),
      ev(12_001, "dev", { op: "ask.close", ask: 3 }),
      ev(12_002, "lead", { op: "ask.close", ask: 1 }),
      ev(12_003, "dev", { op: "ask.close", ask: 1 }),
      ev(12_004, "dev", { op: "ask.close", ask: 4 }),
      ev(12_005, "lead", { op: "ask.close", ask: 4 }),
    ],
    lands: [
      { seq: 12_001, refused: "#3 isn't a question or a step waiting on someone" },
      { seq: 12_002, refused: "only who asked, or a person, closes an ask" },
      { seq: 12_003 },
      { seq: 12_004, refused: "only who asked, or a person, closes an ask" },
      { seq: 12_005 },
    ],
  },
  {
    name: "the branch prefix changes twice after a pull request was merged",
    firstSaved: 8,
    messages: [
      ev(1, "jow", prefix("T")),
      ev(2, "lead", task("its branch fits the second prefix")),
      ev(3, "lead", task("its branch fits the third prefix")),
      ev(4, "lead", task("its branch fits none")),
      ev(5, "jow", merged(7, { branch: "ana/kiwi-2-export" })),
      ev(6, "jow", merged(8, { branch: "job9-3" })),
      ev(7, "jow", merged(9, { branch: "v4x" })),
      onDay(40, say(8, "dev")),
      onDay(40, ev(9, "jow", prefix("kiwi-"))),
      onDay(41, say(10, "dev")),
      onDay(80, say(11, "dev")),
      onDay(80, ev(12, "jow", prefix("job9-"))),
      onDay(81, say(13, "dev")),
      onDay(81, ev(14, "jow", prefix("KIWI-"))),
    ],
    lands: [{ seq: 9 }, { seq: 12 }, { seq: 14 }],
    prs: [
      [2, 7],
      [3, null],
      [4, null],
    ],
  },
  {
    name: "the third prefix fits a pull request merged long ago",
    firstSaved: 5,
    messages: [
      ev(1, "jow", prefix("T")),
      ev(2, "lead", task("its branch fits the third prefix")),
      ev(3, "jow", merged(8, { branch: "job9-02" })),
      onDay(40, say(4, "dev")),
      onDay(40, say(5, "dev")),
      onDay(40, ev(6, "jow", prefix("kiwi-"))),
      onDay(80, say(7, "dev")),
      onDay(80, ev(8, "jow", prefix("job9-"))),
    ],
    lands: [{ seq: 6 }, { seq: 8 }],
    prs: [[2, 8]],
  },
  {
    name: "a merge reported again, long after",
    firstSaved: 7,
    messages: [
      ev(1, "jow", prefix("T")),
      ev(2, "jow", merged(7, { branch: "T4-before-the-task" })),
      ev(3, "jow", merged(8, { branch: "T5-before-the-task" })),
      ev(4, "lead", task("its number was in a branch already")),
      ev(5, "lead", task("this one too")),
      ev(6, "jow", merged(9, { branch: "T5-merged-before-the-task", happened: T - 1000 })),
      onDay(40, say(7, "dev")),
      onDay(40, ev(8, "jow", merged(7, { branch: "T4-before-the-task", at: T + 40 * 86_400_000 }))),
      onDay(40, ev(9, "jow", merged(9, { branch: "T5-merged-before-the-task", at: T + 40 * 86_400_000 }))),
      onDay(80, say(10, "dev")),
      onDay(80, ev(11, "jow", merged(7, { branch: "T4-before-the-task", happened: T + 80 * 86_400_000, at: T + 80 * 86_400_000 }))),
    ],
    lands: [{ seq: 8 }, { seq: 9 }, { seq: 11 }],
    prs: [
      [4, null],
      [5, null],
    ],
  },
  {
    name: "the spec of a request is deleted long after it was closed",
    firstSaved: 11_500,
    messages: [
      say(1, "ana"),
      ev(2, "lead", { op: "spec.set", ask: 1, text: "# The export\n\n- [ ] one" }),
      ev(3, "ana", { op: "spec.result", ask: 1, verdict: "accepted", note: "good" }),
      ev(4, "ana", task("still open when its spec is deleted"), { re: [1] }),
      say(5, "ana"),
      ev(6, "lead", { op: "spec.set", ask: 5, text: "no title" }),
      ev(7, "ana", { op: "spec.result", ask: 5, verdict: "dropped" }),
      say(8, "rui"),
      ev(9, "lead", { op: "spec.set", ask: 8, text: `# ${"a".repeat(199)}🌿 and more` }),
      ev(10, "rui", { op: "spec.result", ask: 8, verdict: "accepted" }),
      onDay(35, say(6000, "dev")),
      onDay(35, say(11_500, "dev")),
      onDay(36, ev(12_001, "lead", { op: "spec.set", ask: 1, text: "- [ ] two" })),
      onDay(36, ev(12_002, "ana", { op: "spec.approve", ask: 5, v: 6 })),
      onDay(36, ev(12_003, "jow", { op: "specs.only.set", on: true })),
      onDay(36, ev(12_004, "lead", task("under an accepted one"), { re: [1] })),
      onDay(36, ev(12_005, "lead", task("under a dropped one"), { re: [5] })),
      onDay(36, ev(12_006, "ana", { op: "spec.delete", ask: 1 })),
      onDay(36, ev(12_007, "ana", { op: "spec.delete", ask: 5 })),
      onDay(36, ev(12_008, "lead", task("under a deleted one"), { re: [1] })),
      onDay(36, ev(12_009, "lead", { op: "spec.set", ask: 1, text: "- [ ] three" })),
      onDay(36, ev(12_010, "ana", { op: "spec.delete", ask: 5 })),
    ],
    lands: [
      { seq: 12_001, refused: "#1's spec is accepted, so it no longer changes" },
      { seq: 12_002, refused: "#5's spec is dropped, so it no longer changes" },
      { seq: 12_003 },
      { seq: 12_004, refused: "#1's spec is accepted: no new work goes under it" },
      { seq: 12_005, refused: "#5's spec is dropped: no new work goes under it" },
      { seq: 12_006 },
      { seq: 12_007 },
      { seq: 12_008, refused: "#1 has no spec yet: write one (kiwi spec write 1 --file spec.md), and a person approves it before any task is filed" },
      { seq: 12_009 },
      { seq: 12_010, refused: "#5 has no spec to delete" },
    ],
    open: [[4, "done", true]],
    kept: [
      [1, "# The export"],
      [5, ""],
      [8, `# ${"a".repeat(199)}`],
    ],
  },
  {
    name: "a reply to a closed spec and to a word about it goes to its room",
    firstSaved: 11_500,
    messages: [
      say(1, "ana"),
      ev(2, "lead", { op: "spec.set", ask: 1, text: "# The export" }),
      say(3, "rui", { re: [1] }),
      ev(4, "ana", { op: "spec.approve", ask: 1, v: 2 }),
      ev(5, "ana", { op: "spec.result", ask: 1, verdict: "accepted" }),
      say(6, "ana"),
      onDay(35, say(6000, "dev")),
      onDay(35, say(11_500, "dev")),
      onDay(36, say(12_001, "rui", { re: [1] })),
      onDay(36, say(12_002, "rui", { re: [3] })),
      onDay(36, say(12_003, "rui", { re: [6] })),
    ],
    lands: [{ seq: 12_001 }, { seq: 12_002 }, { seq: 12_003 }],
    rooms: [
      [12_001, "spec:1"],
      [12_002, "spec:1"],
      [12_003, "general"],
    ],
  },
  {
    name: "a title that is cut in a character of two units",
    firstSaved: 11_500,
    messages: [
      ev(1, "ana", task(`${"a".repeat(199)}🌿 and more`)),
      ev(2, "lead", task("short")),
      ev(3, "lead", { op: "task.update", task: 2, title: `${"b".repeat(199)}🌿 and more` }),
      say(4, "ana", { body: `${"c".repeat(199)}🌿 and more` }),
      ev(5, "lead", task("under it"), { re: [4] }),
      say(6, "ana"),
      say(6000, "dev"),
      say(11_500, "dev"),
      ev(12_001, "lead", task("under it too"), { re: [4] }),
    ],
    lands: [
      { seq: 1, ask: 1 },
      { seq: 5, ask: 4 },
      { seq: 12_001, ask: 4 },
    ],
    titles: [
      [1, "a".repeat(199), "a".repeat(199)],
      [2, "b".repeat(199), null],
      [5, "under it", "c".repeat(199)],
    ],
  },
  {
    name: "other texts that are cut in a character of two units",
    firstSaved: 11_500,
    messages: early([
      say(1, "ana"),
      say(2, "ana"),
      ev(3, "jow", { op: "charter.set", text: `${"a".repeat(1999)}🌿 and more` }),
      ev(4, "jow", { op: "room.create", id: "room0001", name: `${"r".repeat(38)}🌿 and more` }),
      ev(5, "lead", { op: "ask.name", ask: 2, name: `${"g".repeat(78)}🌿 and more` }),
      ev(6, "jow", { op: "hold.set", on: true, note: `${"h".repeat(499)}🌿 and more` }),
    ]),
    lands: [{ seq: 5, ask: 2, goal: `${"g".repeat(78)}…` }],
    texts: ["a".repeat(1999), "h".repeat(499), `${"r".repeat(38)}…`],
  },
  {
    name: "a request an agent filed from an issue, whose task is deleted",
    firstSaved: 11_500,
    messages: [
      say(1, "ana"),
      ev(2, "dev", { ...task("from an issue"), issue: { repo: "o/r", number: 1 } }),
      ev(3, "dev", { op: "task.update", task: 2, title: "another title" }),
      ev(4, "jow", { op: "task.delete", task: 2 }),
      say(6000, "dev"),
      ev(11_400, "dev", { ...task("from another issue"), issue: { repo: "o/r", number: 2 } }),
      ev(11_401, "jow", { op: "task.delete", task: 11_400 }),
      say(11_500, "dev"),
      ev(12_001, "lead", { op: "spec.set", ask: 2, text: "# One" }),
      ev(12_002, "lead", { op: "spec.set", ask: 11_400, text: "# Two" }),
      ev(12_003, "lead", task("under it"), { re: [2] }),
    ],
    lands: [{ seq: 12_001 }, { seq: 12_002 }, { seq: 12_003, ask: 2 }],
  },
];

const hut = { room: "hutroom1" };
const block = (at: number): Raw[] => [
  say(at + 1, "ana", hut),
  say(at + 2, "jow", { ...hut, re: [at + 1] }),
  say(at + 3, "ana", { ...hut, kind: "ask", to: ["jow"], choices: ["a", "b"] }),
  say(at + 4, "jow", { ...hut, re: [at + 3], body: "a" }),
  say(at + 5, "ana", { ...hut, kind: "ask", to: ["jow"] }),
  say(at + 6, "rui"),
  say(at + 7, "rui", { re: [at + 6] }),
  say(at + 8, "rui", { kind: "ask", to: ["jow"] }),
  ev(at + 10, "jow", task("by a person"), { re: [at + 1] }),
  ev(at + 11, "lead", task("by the lead"), { re: [at + 1] }),
  ev(at + 12, "lead", { op: "spec.set", ask: at + 1, text: "- [ ] inner" }),
  ev(at + 13, "lead", task("under an open one"), { re: [at + 6] }),
  ev(at + 14, "lead", { op: "task.add", title: "a part", from: at + 10 }, { re: [at + 1] }),
  ev(at + 15, "rui", { op: "msg.react", seq: at + 1, emoji: "👍" }),
  ev(at + 16, "jow", { op: "ask.close", ask: at + 3 }),
  ev(at + 17, "lead", { op: "spec.ready", ask: at + 1, v: at }),
  ev(at + 18, "lead", { op: "spec.ready", ask: at + 6, v: at }),
  ev(at + 19, "jow", { op: "msg.delete", seq: at + 2 }, hut),
  ev(at + 20, "rui", { op: "msg.delete", seq: at + 7 }),
  say(at + 21, "rui", hut),
];
const members = ["jow", "ana"].map((name) => ({ name, pk: `pk-${name}` }));
const messages = [ev(1, "jow", { op: "room.create", id: "hutroom1", name: "hut", members }), ...block(10), say(6000, "dev"), ...block(9000), say(11_500, "dev")];
const now = T + 100 * 86_400_000;
const kept: { base?: FoldBase } = {};
fold(messages as unknown as Message[], roster as unknown as Roster, now, null, null, null, (b) => void (kept.base = b));
const ticked = (ask: number, seq: number) => ({ kind: "ticked" as const, ask, boxes: 1, seq });
const base: FoldBase = { ...kept.base!, secret: [["hutroom1", { n: 1, seals: [] }]], offDuty: { left: [["lead", 9000]], notes: [ticked(9001, 9017), ticked(9006, 9018)] } };
const filtered = { messages, base, board: publicBoard(base) };

const inHut = { room: "hutroom1" };
const inChat = { room: "chatroom" };
const seats = (...names: string[]) => names.map((name) => ({ name, pk: `pk-${name}` }));
const esc = { kind: "ask", esc: true };
const replies: Raw[] = [
  ev(1, "jow", { op: "room.create", id: "hutroom1", name: "hut", members: seats("jow", "ana", "lead") }),
  ev(2, "jow", { op: "room.create", id: "chatroom", name: "", members: seats("jow", "ana"), dm: true }),
  say(3, "lead", { kind: "ask", to: ["ana", "rui"] }),
  say(4, "dev", { kind: "ask", to: ["jow"] }),
  ev(5, "jow", task("a task")),
  say(6, "lead", { ...esc, to: ["jow"], choices: ["ship", "wait"], check: { phase: "pre-ship", decider: "jow", artifact: { kind: "run", id: "123" } }, holds: [5] }),
  say(7, "dev", { ...esc, to: ["jow"], choices: ["yes", "no"] }),
  say(8, "ana", { ...inHut, re: [3] }),
  say(9, "jow", { ...inHut, re: [4] }),
  say(10, "jow", { ...inHut, re: [6], body: "ship" }),
  say(11, "jow", { ...inHut, re: [7], body: "yes" }),
  say(12, "lead", { ...inHut, kind: "ask", to: ["ana"] }),
  say(13, "ana", { ...inHut, re: [12] }),
  say(14, "jow", { ...inChat, kind: "ask", to: ["ana"] }),
  say(15, "ana", { ...inChat, re: [14] }),
  say(16, "jow", { ...inChat, kind: "ask", to: ["ana"] }),
  say(17, "lead", { ...inHut, kind: "ask", to: ["jow"] }),
  say(18, "jow", { ...inHut, re: [4, 17] }),
  say(19, "ana", { ...inHut, re: [5] }),
  say(20, "jow", { ...inHut, task: 5 }),
  say(21, "rui", { re: [5] }),
  say(22, "ana", { ...inChat, re: [4] }),
  say(6000, "dev"),
  say(11_500, "dev"),
  say(12_001, "ana", { ...inChat, re: [16] }),
  say(12_002, "ana", { ...inHut, re: [3] }),
  say(12_003, "rui", { re: [3] }),
  say(12_004, "jow", { re: [6], body: "ship" }),
  say(12_005, "jow", { re: [7], body: "yes" }),
  say(12_006, "jow", { re: [4] }),
];
const letter = (m: Raw): Raw => {
  const id = (m["ev"] as { id?: string } | undefined)?.id;
  const text = { iv: "a", ct: "b" };
  if (id === undefined && m["room"] === undefined) return m;
  return ev(m.seq, m.from, id === undefined ? { op: "room.msg", room: m["room"], n: 1, ...text } : { op: "room.seal", id, n: 1, keys: ["x"], meta: text });
};
const answers = {
  firstSaved: 11_500,
  inside: replies,
  outside: replies.map(letter),
  then: {
    open: { inside: [3, 4, 6, 7, 16], outside: [3, 4, 6, 7] },
    answered: { inside: [[12, 13], [17, 18]], outside: [] },
    checks: [],
    posters: ["rui"],
  },
  now: {
    open: { inside: [], outside: [] },
    answered: { inside: [[3, 12_003], [12, 13], [17, 18]], outside: [[3, 12_003]] },
    checks: [12_004],
    posters: ["rui"],
  },
};

const shut = { room: "hutroom1", sealed: { room: "hutroom1", n: 1 } };
const check = (more: object = {}) => ({ ...esc, to: ["jow"], choices: ["ship", "wait"], holds: [2], check: { phase: "pre-ship", decider: "jow", artifact: { kind: "run", id: "123" }, ...more } });
const hutSeal = { op: "room.seal", id: "hutroom1", n: 1, keys: ["x"], meta: { iv: "a", ct: "b" } };
const sealedIn: Raw[] = [
  ev(1, "jow", hutSeal, { opened: { name: "hut", members: seats("jow", "ana", "lead") }, proven: true }),
  ev(2, "jow", task("a task")),
  say(3, "lead", check()),
  say(4, "jow"),
  say(5, "ana", shut),
  ev(6, "jow", { op: "react", seq: 5, emoji: "x" }, shut),
  ev(7, "ana", { op: "react", seq: 4, emoji: "x" }, shut),
  ev(8, "jow", { op: "msg.edit", seq: 4, body: "changed" }, shut),
  ev(9, "jow", { op: "msg.delete", seq: 4 }, shut),
  ev(10, "ana", { op: "msg.edit", seq: 5, body: "changed" }, shut),
  say(11, "lead", { ...check({ replaces: 3 }), ...shut }),
  say(12, "lead", { ...check(), ...shut }),
  ev(13, "lead", { op: "spec.set", ask: 2, text: "# One" }),
  say(14, "lead", { ...shut, kind: "ask", to: ["jow"], choices: ["yes", "no"], holds: [2] }),
  ev(15, "jow", { op: "task.add", title: "after an answer", steps: [{ words: "wait", by: "jow", detector: { kind: "answered", ask: 14 } }] }),
  say(16, "jow", { ...shut, re: [14], body: "yes" }),
  say(17, "jow", { ...shut, re: [2], to: ["rui"] }),
  say(18, "ana", { ...shut, task: 2 }),
  say(19, "rui", shut),
  say(20, "ana", shut),
  say(21, "ana"),
  say(22, "ana", shut),
  ev(23, "ana", { op: "msg.delete", seq: 5 }, shut),
  say(6000, "dev"),
  say(11_500, "dev"),
  ev(12_001, "ana", { op: "msg.edit", seq: 22, body: "changed" }, shut),
  ev(12_002, "jow", { op: "msg.edit", seq: 4, body: "changed" }, shut),
  ev(12_003, "jow", { op: "msg.edit", seq: 4, body: "changed" }),
  say(12_004, "jow", { re: [3], body: "ship" }),
];
const unopened = (m: Raw): Raw => {
  const { opened: _opened, proven: _proven, ...rest } = m;
  return m["sealed"] === undefined ? (rest as Raw) : { ...ev(m.seq, m.from, { op: "room.msg", room: "hutroom1", n: 1, iv: "a", ct: "b" }), id: `outer${m.seq}` };
};
const overlay = "a reaction, an edit or a deletion in a members-only room is for a message in that room";
const noCheck = "a check is asked where everybody can see it, not in a members-only room";
const sealed = {
  inside: sealedIn,
  outside: sealedIn.map(unopened),
  refused: [
    [7, overlay],
    [8, overlay],
    [9, overlay],
    [11, noCheck],
    [12, noCheck],
    [19, "rui wasn't in that members-only room, or wrote with a key it no longer uses"],
    [12_002, overlay],
  ],
};

const noisyIn: Raw[] = [
  ev(1, "jow", hutSeal, { opened: { name: "hut", members: seats("jow", "ana", "lead") }, proven: true }),
  ev(2, "jow", task("a task")),
  ev(3, "jow", { op: "hold.set", on: true }),
  say(4, "dev", { kind: "ask", to: ["lead"] }),
  ev(5, "jow", { op: "hold.set", on: false }),
  say(6, "ghost", { kind: "ask", sigOk: false }),
  say(7, "jow", { re: [4] }),
  say(8, "ana", { re: [7] }),
  say(9, "rui", { ...shut, kind: "ask" }),
  say(10, "ana", { ...check(), ...shut }),
  say(11, "ana", { re: [10] }),
  say(12, "jow", { re: [11] }),
  say(13, "rui", { re: [9] }),
  say(15, "jow", { re: [14] }),
  say(16, "ana", { re: [15] }),
  { ...say(17, "dev", { kind: "ask", to: ["lead"] }), id: "m4" },
  say(18, "ana", { ...shut, kind: "ask" }),
  say(19, "jow", { ...shut, re: [18] }),
  say(20, "lead", { ...shut, re: [10] }),
  say(6000, "ana", { re: [8] }),
  say(11_500, "dev"),
  say(11_501, "jow", { re: [6000] }),
];
const noisy = { inside: noisyIn, outside: noisyIn.map(unopened), general: [7, 8, 11, 12, 13, 15, 16, 6000, 11_500, 11_501] };

const again = (m: Raw, seq: number): Raw => {
  const { sealed: _sealed, ...rest } = m;
  return { ...rest, seq, rts: T + seq * 1000 };
};
const letters: Raw[] = [
  say(4, "ana", shut),
  ev(5, "ana", { op: "msg.edit", seq: 4, body: "changed" }, shut),
  ev(6, "jow", { op: "msg.delete", seq: 3 }, { sealed: shut.sealed }),
];
const copies = {
  messages: [
    ev(1, "jow", hutSeal, { opened: { name: "hut", members: seats("jow", "ana", "lead") }, proven: true }),
    ev(2, "jow", task("a task")),
    say(3, "jow"),
    ...letters,
    ...letters.map((m) => again(m, m.seq + 3)),
    { ...say(10, "jow", shut), id: "m3" },
    say(6000, "dev"),
    say(11_500, "dev"),
    ...letters.map((m) => again(m, m.seq + 12_000)),
  ],
  refused: [
    [6, overlay],
    ...[7, 8, 9].map((seq) => [seq, `a copy of #${seq - 3}, sent again`]),
    [10, "a copy of #3, sent again"],
    ...[12_004, 12_005, 12_006].map((seq) => [seq, `a copy of #${seq - 12_000}, sent again`]),
  ],
};

const edit = (seq: number, from: string, of: number, body: string) => ev(seq, from, { op: "msg.edit", seq: of, body });
const asked = (...more: Raw[]): Raw[] => [
  say(1, "ana", { body: "first words" }),
  ev(2, "lead", task("a task"), { re: [1] }),
  ev(3, "ana", { op: "ask.name", ask: 1, name: "the goal" }),
  ...more,
  say(6000, "dev"),
  say(11_500, "dev"),
  say(11_501, "dev"),
];
const answeredAway = (...more: Raw[]): Raw[] => [
  ev(1, "jow", { op: "lead.standby", name: "dev", on: true }),
  say(2, "helper", { kind: "blocking", to: ["lead"], body: handedOver("helper", "Which database?", {}) }),
  ev(3, "lead", { op: "lead.duty", to: "dev", from: 0, checkpoint: "#2 is open" }),
  say(4, "dev", { re: [2], to: ["helper"], body: "first words" }),
  ...more,
  say(6000, "helper"),
  say(11_500, "helper"),
  say(11_501, "helper"),
];
const edited = {
  roster: [...roster, seat("helper", "agent")],
  cases: [
    { name: "a request edited twice", messages: asked(edit(4, "ana", 1, "second words"), edit(5, "ana-phone", 1, "third words")), words: "third words", refused: [] },
    { name: "the same two edits the other way round", messages: asked(edit(4, "ana-phone", 1, "third words"), edit(5, "ana", 1, "second words")), words: "second words", refused: [] },
    { name: "an edit long after the request", messages: [...asked(), edit(11_502, "ana", 1, "second words")], words: "second words", refused: [] },
    { name: "an edit longer than a heading", messages: asked(edit(4, "ana", 1, `  ${"long ".repeat(60)}`)), words: "long ".repeat(40), refused: [] },
    { name: "an edit by somebody else", messages: asked(edit(4, "rui", 1, "not mine")), words: "first words", refused: [4] },
    { name: "deleted after an edit", messages: asked(edit(4, "ana", 1, "second words"), ev(5, "ana", { op: "msg.delete", seq: 1 })), words: "[deleted]", refused: [] },
    { name: "edited after it was deleted", messages: asked(ev(4, "ana", { op: "msg.delete", seq: 1 }), edit(5, "ana", 1, "second words")), words: "[deleted]", refused: [5] },
    { name: "an answer given while the lead was away, edited twice", messages: answeredAway(edit(5, "dev", 4, "second words"), edit(6, "dev", 4, "third\nwords")), said: "third words", refused: [] },
    { name: "such an answer, edited by somebody else", messages: answeredAway(edit(5, "helper", 4, "not mine")), said: "first words", refused: [5] },
    { name: "such an answer, deleted after an edit", messages: answeredAway(edit(5, "dev", 4, "second words"), ev(6, "dev", { op: "msg.delete", seq: 4 })), said: "[deleted]", refused: [] },
  ],
};

const lateIn: Raw[] = [
  ev(1, "jow", hutSeal, { opened: { name: "hut", members: seats("jow", "ana", "ana-phone", "lead") }, proven: true }),
  say(2, "ana"),
  say(3, "ana"),
  say(4, "rui"),
  say(5, "ana", shut),
  say(6, "ana"),
  say(7, "ana"),
  say(8, "ana"),
  say(9, "ana", shut),
  edit(10, "ana", 2, "second words"),
  edit(11, "ana-phone", 2, "third words"),
  edit(12, "ana", 3, "second words"),
  ev(13, "ana", { op: "msg.delete", seq: 3 }),
  edit(14, "ana", 4, "not mine"),
  ev(15, "ana", { op: "msg.edit", seq: 5, body: "second words" }, shut),
  edit(16, "ana", 7, "second words"),
  edit(17, "ana", 8, "second words"),
  { ...edit(18, "ana", 2, "a copy"), id: "m10" },
  ev(19, "ana", { op: "msg.edit", seq: 9, body: "second words" }, shut),
  say(6000, "dev"),
  edit(6001, "dev", 6000, "second words"),
  say(11_500, "dev"),
  edit(11_501, "ana", 6, "second words"),
  edit(11_502, "ana", 7, "third words"),
  ev(11_503, "ana", { op: "msg.delete", seq: 8 }),
  ev(11_504, "ana", { op: "msg.delete", seq: 9 }, shut),
  say(17_000, "dev"),
];
const late = {
  inside: lateIn,
  outside: lateIn.map(unopened),
  refused: [14, 18],
  edits: [
    [2, 11],
    [5, 15],
    [6, 11_501],
    [7, 11_502],
    [6000, 6001],
  ],
  hidden: [5, 9],
  packed: { inside: [2, 9, 3, 10, 1, 11_495, 1, 11_495, 5993, 1], outside: [2, 9, 4, 11_495, 1, 11_495, 5993, 1] },
  lists: [
    ["no edit", [], true, []],
    ["an edit that is the last message", [2, 16_998], true, [[2, 17_000]]],
    ["an edit after the last message", [2, 16_999], false, null],
    ["a line after the last message", [17_001, 1], false, null],
    ["a line without its edit", [2], true, null],
    ["an edit of itself", [2, 0], true, null],
    ["a step back", [5, 1, -2, 1], true, null],
    ["a half step", [2, 1.5], true, null],
    ["a step as text", ["2", 1], true, null],
    ["a step of 2^53", [2 ** 53, 1], true, null],
    ["no list", "2,9", true, null],
  ],
};

const far = 2 ** 53;
const lists: [name: string, runs: unknown[], kept: boolean][] = [
  ["empty", [], true],
  ["a run to the last message", [1, 11_500, 0], true],
  ["a run past the last message", [1, 11_501, 0], false],
  ["a gap past the last message", [11_501, 1, 0], false],
  ["a length of 10^15", [1, 1e15, 0], false],
  ["a length of 10^15, then a gap back", [1, 1e15, 0, -1e15, 1, 0], false],
  ["the largest safe gap", [far - 1, 1, 0], false],
  ["a gap of 2^53", [far, 1, 0], false],
  ["a length of 2^53", [1, far, 0], false],
  ["a gap of 2^53 + 2", [far + 2, 1, 0], false],
  ["a gap of 2^62", [2 ** 62, 1, 0], false],
  ["a gap of 1e300", [1e300, 1, 0], false],
  ["a run inside, then a gap of 2^53", [1, 1, 0, far, 1, 0], false],
  ["a gap of -(2^53)", [-far, 1, 0], false],
  ["a gap of -(2^53), then a run back to the last message", [-far, far + 11_500, 0], false],
  ["a gap of 1.5", [1.5, 1, 0], false],
  ["a length of 1.5", [1, 1.5, 0], false],
  ["a gap of -5", [-5, 1, 0], true],
  ["two gaps far below zero", [1 - far, 1, 0, 1 - far, 1, 0, 1, 1, 0], true],
  ["a gap of 0", [0, 1, 0], true],
  ["a gap as text", ["5", 1, 0], true],
  ["no gap", [null, 1, 0], true],
  ["an index of 2^53", [1, 1, far], true],
  ["two parts", [1, 1], true],
];

writeFileSync(join(import.meta.dir, "rules_40.json"), `${JSON.stringify({ now, roster, cases, filtered, answers, sealed, noisy, copies, edited, late, lists })}\n`);
