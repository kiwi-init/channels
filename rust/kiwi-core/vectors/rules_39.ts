import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Persona } from "@kiwi/core/personality.ts";

const T = 1_800_000_000_000;

type Raw = Record<string, unknown> & { seq: number; from: string };
interface Seat {
  name: string;
  pk: string;
  owner: boolean;
  at: number;
  active: boolean;
  kind: "human" | "agent";
  persona?: Persona;
}
interface Case {
  name: string;
  roster: Seat[];
  messages: Raw[];
  refused: number[];
  lead: string | null;
  left?: Record<string, number>;
  personaBefore?: Record<string, { seq: number; persona: Persona | null }>;
  approved?: string | null;
  open?: number[];
  asked?: number[];
  verdict?: string | null;
  boxes?: [string, boolean][];
}

const raw = (seq: number, from: string, more: object, pk = `pk-${from}`): Raw => ({ v: 1, id: `m${seq}`, seq, from, pk, sigOk: true, ts: T + seq * 1000, rts: T + seq * 1000, ops: 37, ...more });
const say = (seq: number, from: string, pk?: string) => raw(seq, from, { kind: "msg", body: `post ${seq}` }, pk);
const ev = (seq: number, from: string, e: object, pk?: string) => raw(seq, from, { kind: "event", body: "", ev: e }, pk);
const only = ev(1, "jow", { op: "main.lead.set", on: true });
const standby = (seq: number, name: string) => ev(seq, "jow", { op: "lead.standby", name, on: true });
const duty = (seq: number, by: string, to: string, from: number) => ev(seq, by, { op: "lead.duty", to, from, checkpoint: "the fence is half green" });
const gone = (seq: number, name: string, by = name, pk = `pk-${name}`) => ev(seq, by, { op: "member.gone", member: name, pk });
const back = (seq: number, name: string) => ev(seq, "jow", { op: "member.back", member: name, pk: `pk-${name}` });
const right = (seq: number, name: string, lead: boolean, wasLead: boolean, pk = `pk-${name}`) => ev(seq, "jow", { op: "scope.set", member: name, pk, scopes: null, lead, wasLead });
const role = (seq: number, name: string, to: string | null) => ev(seq, "jow", { op: "role.set", member: name, role: to });

const jow: Seat = { name: "jow", pk: "pk-jow", owner: true, at: 0, active: true, kind: "human" };
const seat = (name: string, more: Partial<Seat> & Record<string, unknown> = {}): Seat => ({ name, pk: `pk-${name}`, owner: false, at: 0, active: true, kind: "agent", ...more });
const persona = (role: "lead" | "builder"): Persona => ({ name: role, role, capabilities: [], areas: [], instructions: "" });
const lead = { persona: persona("lead") };
const ann = (active: boolean): Seat => seat("ann", { kind: "human", active, answersDecisions: true });

const chain = [only, standby(2, "win"), standby(3, "fox"), say(4, "owl"), duty(5, "jow", "win", 0), say(6, "win"), say(7, "owl"), duty(8, "win", "fox", 5), say(9, "fox"), say(10, "win")];
const spec = [raw(1, "jow", { kind: "msg", body: "paint the fence" }), ev(2, "owl", { op: "spec.set", ask: 1, text: "# Fence\n\n- [ ] green\n" }), ev(3, "ann", { op: "spec.approve", ask: 1, v: 2 })];
const question = [raw(1, "owl", { kind: "ask", body: "green or blue?", to: ["jow"], esc: true }), raw(2, "ann", { kind: "msg", body: "green", re: [1] })];
const daily = [ev(1, "jow", { op: "checkpoint.ask", asks: [{ agent: "win", tasks: [7] }], unreachable: ["owl"] })];

const write = (seq: number, text: string, v?: number) => ev(seq, "owl", { op: "spec.set", ask: 1, text, ...(v ? { v } : {}) });
const judge = (seq: number, by: string, verdict: string, v?: number) => ev(seq, by, { op: "spec.result", ask: 1, verdict, ...(verdict === "back" ? { note: "the gate" } : {}), ...(v ? { v } : {}) });
const spec39 = (more: Raw[]): Raw[] => [raw(1, "jow", { kind: "msg", body: "paint the fence" }), write(2, "# Fence\n\n- [x] green\n- [ ] dry"), ev(3, "jow", { op: "spec.approve", ask: 1, v: 2 }), ...more];
const here = [jow, seat("owl", lead)];

const cases: Case[] = [
  { name: "the lead leaves", roster: [jow, seat("owl", { ...lead, active: false }), seat("win")], messages: [only, say(2, "owl"), say(3, "win"), gone(4, "owl"), say(5, "win")], refused: [3, 5], lead: null, left: { "pk-owl": 4 } },
  { name: "a post after leaving stays refused", roster: [jow, seat("owl", { ...lead, active: false })], messages: [only, say(2, "owl"), gone(3, "owl"), say(4, "owl"), gone(5, "owl", "jow")], refused: [4], lead: null, left: { "pk-owl": 3 } },
  { name: "the owner takes the lead's key away", roster: [jow, seat("owl", { ...lead, active: false })], messages: [only, say(2, "owl"), gone(3, "owl", "jow"), say(4, "owl")], refused: [4], lead: null, left: { "pk-owl": 3 } },
  { name: "the lead leaves without a word", roster: [jow, seat("owl", { ...lead, active: false }), seat("win")], messages: [only, say(2, "owl"), say(3, "win"), say(4, "owl"), say(5, "win")], refused: [3, 5], lead: null, left: { "pk-owl": 5 } },
  { name: "somebody without the right says the lead is gone", roster: [jow, seat("owl", { ...lead, active: false }), seat("win")], messages: [only, say(2, "owl"), gone(3, "owl", "win"), say(4, "win")], refused: [3, 4], lead: null, left: { "pk-owl": 4 } },
  { name: "handed on twice, all here", roster: [jow, seat("owl", lead), seat("win"), seat("fox")], messages: chain, refused: [7, 10], lead: "fox" },
  { name: "handed on twice, then the one in the middle leaves", roster: [jow, seat("owl", lead), seat("win", { active: false }), seat("fox")], messages: [...chain, gone(11, "win"), say(12, "fox"), say(13, "owl")], refused: [7, 10, 13], lead: "fox", left: { "pk-win": 11 } },
  { name: "handed on twice, then the one in the middle leaves without a word", roster: [jow, seat("owl", lead), seat("win", { active: false }), seat("fox")], messages: [...chain, say(12, "fox"), say(13, "owl")], refused: [7, 10, 13], lead: "fox", left: { "pk-win": 11 } },
  { name: "the one on duty leaves and the owner names the next", roster: [jow, seat("owl", lead), seat("win", { active: false }), seat("fox")], messages: [only, standby(2, "win"), standby(3, "fox"), duty(4, "jow", "win", 0), say(5, "win"), gone(6, "win"), say(7, "owl"), duty(8, "jow", "fox", 0), say(9, "fox"), say(10, "owl")], refused: [10], lead: "fox", left: { "pk-win": 6 } },
  { name: "the one on duty is gone without a word and the owner names the next", roster: [jow, seat("owl", lead), seat("win", { active: false }), seat("fox")], messages: [only, standby(2, "win"), standby(3, "fox"), duty(4, "jow", "win", 0), say(5, "win"), duty(8, "jow", "fox", 0), say(9, "fox")], refused: [], lead: "fox", left: { "pk-win": 6 } },
  { name: "the owner took the duty from one that left without a word later", roster: [jow, seat("owl", lead), seat("win", { active: false }), seat("fox")], messages: [only, standby(2, "win"), standby(3, "fox"), duty(4, "jow", "win", 0), say(5, "win"), duty(6, "jow", "fox", 4), say(7, "fox")], refused: [], lead: "fox", left: { "pk-win": 8 } },
  { name: "the owner gave the duty back from one that left without a word later", roster: [jow, seat("owl", lead), seat("win", { active: false })], messages: [only, standby(2, "win"), duty(4, "jow", "win", 0), say(5, "win"), duty(6, "jow", "owl", 4), say(7, "owl")], refused: [], lead: "owl", left: { "pk-win": 8 } },
  { name: "nobody hands over to one that left", roster: [jow, seat("owl", lead), seat("win", { active: false })], messages: [only, standby(2, "win"), say(3, "win"), gone(4, "win"), duty(5, "owl", "win", 0), standby(6, "win"), say(7, "owl")], refused: [3, 5, 6], lead: "owl", left: { "pk-win": 4 } },
  { name: "nobody hands over to one that left without a word", roster: [jow, seat("owl", lead), seat("win", { active: false })], messages: [only, standby(2, "win"), say(3, "win"), duty(5, "owl", "win", 0), standby(6, "win"), say(7, "owl")], refused: [3, 5, 6], lead: "owl", left: { "pk-win": 4 } },
  { name: "the role is taken away", roster: [jow, seat("owl", { persona: persona("builder") })], messages: [only, say(2, "owl"), right(3, "owl", false, true), say(4, "owl")], refused: [4], lead: null, personaBefore: { "pk-owl": { seq: 3, persona: persona("lead") } } },
  { name: "the role comes later", roster: [jow, seat("win", lead)], messages: [only, say(2, "win"), right(3, "win", true, false), say(4, "win")], refused: [2], lead: "win", personaBefore: { "pk-win": { seq: 3, persona: persona("builder") } } },
  { name: "the role goes from one to the other", roster: [jow, seat("owl", { persona: persona("builder") }), seat("win", lead)], messages: [only, say(2, "owl"), say(3, "win"), right(4, "owl", false, true), right(5, "win", true, false), say(6, "owl"), say(7, "win")], refused: [3, 6], lead: "win", personaBefore: { "pk-owl": { seq: 4, persona: persona("lead") }, "pk-win": { seq: 5, persona: persona("builder") } } },
  { name: "a new key under the same name, both lead", roster: [jow, seat("owl", { ...lead, active: false }), seat("owl", { ...lead, pk: "pk-owl2", at: T + 3500 })], messages: [only, say(2, "owl"), gone(3, "owl"), say(5, "owl", "pk-owl2")], refused: [], lead: "owl", left: { "pk-owl": 3 } },
  { name: "a new key under the lead's name never led", roster: [jow, seat("owl", { ...lead, active: false }), seat("owl", { pk: "pk-owl2", at: T + 3500, persona: persona("builder") })], messages: [only, say(2, "owl"), gone(3, "owl"), say(5, "owl", "pk-owl2")], refused: [5], lead: null, left: { "pk-owl": 3 } },
  { name: "the lead has the name of one that never led", roster: [jow, seat("owl", { active: false, persona: persona("builder") }), seat("owl", { ...lead, pk: "pk-owl2", at: T + 3500 })], messages: [only, say(2, "owl"), gone(3, "owl"), say(5, "owl", "pk-owl2")], refused: [2], lead: "owl", left: { "pk-owl": 3 } },
  { name: "a new key under the name of the one that was on duty", roster: [jow, seat("owl", lead), seat("win", { active: false }), seat("win", { pk: "pk-win2", at: T + 6500 })], messages: [only, standby(2, "win"), duty(3, "jow", "win", 0), say(4, "win"), say(5, "owl"), gone(6, "win"), say(8, "win", "pk-win2"), say(9, "owl")], refused: [5, 8], lead: "owl", left: { "pk-win": 6 } },
  { name: "the lead is let back in", roster: [jow, seat("owl", lead)], messages: [only, say(2, "owl"), gone(3, "owl", "jow"), say(4, "owl"), back(5, "owl"), say(6, "owl")], refused: [4], lead: "owl" },
  { name: "roles set by the owner, back and forth", roster: [jow, seat("owl"), seat("win")], messages: [only, say(2, "owl"), role(3, "win", "lead"), say(4, "owl"), say(5, "win"), role(6, "owl", "lead"), say(7, "owl"), say(8, "win"), role(9, "owl", null), say(10, "owl")], refused: [2, 4, 8, 10], lead: null },
  { name: "handed on, then the role of the one before is taken away", roster: [jow, seat("owl"), seat("win")], messages: [only, role(2, "owl", "lead"), say(3, "owl"), standby(4, "win"), duty(5, "jow", "win", 0), say(6, "win"), role(7, "owl", null), say(8, "win"), say(9, "owl")], refused: [9], lead: "win" },
  { name: "handed on by the lead, and back", roster: [jow, seat("owl", lead), seat("win", { active: false })], messages: [only, standby(2, "win"), duty(3, "owl", "win", 0), say(4, "win"), say(5, "owl"), duty(6, "win", "owl", 3), say(7, "owl"), say(8, "win"), gone(9, "win")], refused: [5, 8], lead: "owl", left: { "pk-win": 9 } },
  { name: "a role, then a personality", roster: [jow, seat("owl"), seat("win", lead)], messages: [only, role(2, "win", "lead"), say(3, "win"), say(4, "owl"), right(5, "win", true, true), say(6, "win")], refused: [4], lead: "win", personaBefore: { "pk-win": { seq: 5, persona: null } } },
  { name: "the lead by role leaves", roster: [jow, seat("owl", { active: false })], messages: [only, role(2, "owl", "lead"), say(3, "owl"), gone(4, "owl")], refused: [], lead: null, left: { "pk-owl": 4 } },
  { name: "a person approves a spec and leaves", roster: [jow, seat("owl", lead), ann(false)], messages: [...spec, gone(4, "ann"), ev(5, "ann", { op: "spec.result", ask: 1, verdict: "dropped" })], refused: [5], lead: "owl", left: { "pk-ann": 4 }, approved: "ann" },
  { name: "a person answers for the owner and leaves", roster: [jow, seat("owl", lead), ann(false)], messages: [...question, gone(3, "ann")], refused: [], lead: "owl", left: { "pk-ann": 3 }, open: [] },
  { name: "one of the agents asked for a checkpoint leaves", roster: [jow, seat("owl", { active: false }), seat("win")], messages: [...daily, gone(2, "owl"), ev(3, "jow", { op: "checkpoint.ask", asks: [{ agent: "win", tasks: [7] }], unreachable: ["owl"] })], refused: [3], lead: null, left: { "pk-owl": 2 }, asked: [1] },
  ...["accepted", "back", "dropped"].flatMap((verdict): Case[] => [
    { name: `${verdict}, and the words changed meanwhile`, roster: here, messages: spec39([write(4, "# Fence\n\n- [x] blue\n- [ ] dry"), judge(5, "jow", verdict, 2)]), refused: [5], lead: "owl", verdict: null },
    { name: `${verdict}, and a box was only ticked meanwhile`, roster: here, messages: spec39([write(4, "# Fence\n\n- [x] green\n- [x] dry"), judge(5, "jow", verdict, 2)]), refused: [], lead: "owl", verdict: verdict === "back" ? null : verdict },
    { name: `${verdict}, and a tick was taken back meanwhile`, roster: here, messages: spec39([write(4, "# Fence\n\n- [ ] green\n- [ ] dry"), judge(5, "jow", verdict, 2)]), refused: [5], lead: "owl", verdict: null },
    { name: `${verdict} without a version counts as before`, roster: here, messages: spec39([write(4, "# Fence\n\n- [x] blue\n- [ ] dry"), judge(5, "jow", verdict)]), refused: [], lead: "owl", verdict: verdict === "back" ? null : verdict },
  ]),
  { name: "a decision about the newest words, after an older one was refused", roster: here, messages: spec39([write(4, "# Fence\n\n- [x] green\n- [ ] dry\n- [ ] gate"), judge(5, "jow", "accepted", 2), judge(6, "jow", "accepted", 4)]), refused: [5], lead: "owl", verdict: "accepted" },
  { name: "words changed and changed back", roster: here, messages: spec39([write(4, "# Fence\n\n- [x] blue\n- [ ] dry"), write(5, "# Fence\n\n- [x] green\n- [ ] dry"), judge(6, "jow", "accepted", 2)]), refused: [6], lead: "owl", verdict: null },
  { name: "the lead closes a spec whose words changed", roster: here, messages: spec39([write(4, "# Fence\n\n- [x] blue\n- [x] dry"), judge(5, "owl", "accepted", 2)]), refused: [5], lead: "owl", verdict: null },
  { name: "only the line ends changed", roster: here, messages: spec39([write(4, "# Fence\r\n\r\n- [x] green\r\n- [ ] dry\r\n"), judge(5, "jow", "accepted", 2)]), refused: [], lead: "owl", verdict: "accepted", boxes: [["green", true], ["dry", false]] },
  { name: "the lead can't close a spec with Windows line ends and an open box", roster: here, messages: spec39([write(4, "# Fence\r\n\r\n- [x] green\r\n- [ ] dry\r\n"), judge(5, "owl", "accepted", 4), write(6, "# Fence\r\n\r\n- [x] green\r\n- [x] dry\r\n"), judge(7, "owl", "accepted", 6)]), refused: [5], lead: "owl", verdict: "accepted", boxes: [["green", true], ["dry", true]] },
];

writeFileSync(join(import.meta.dir, "rules_39.json"), `${JSON.stringify({ now: T + 100_000, cases })}\n`);
