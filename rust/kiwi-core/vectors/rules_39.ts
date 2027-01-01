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
  joined?: Record<string, number>;
  personaBefore?: Record<string, { seq: number; persona: Persona | null }>;
  decidedBefore?: Record<string, { seq: number; on: boolean }>;
  approved?: string | null;
  open?: number[];
  asked?: number[];
  checks?: [seq: number, choice: string | null, by: string | null][];
  verdict?: string | null;
  boxes?: [string, boolean][];
  stands?: [seq: number, room: string, place: string, root: number][];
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
const specSaying = (text: string, more: Raw[]): Raw[] => [raw(1, "jow", { kind: "msg", body: "paint the fence" }), write(2, text), ev(3, "jow", { op: "spec.approve", ask: 1, v: 2 }), ...more];
const spec39 = (more: Raw[]): Raw[] => specSaying("# Fence\n\n- [x] green\n- [ ] dry", more);
const rewritten = (name: string, was: string, is: string, stands: boolean, boxes: [string, boolean][]): Case => ({
  name,
  roster: here,
  messages: specSaying(was, [write(4, is), judge(5, "jow", "accepted", 2)]),
  refused: stands ? [] : [5],
  lead: "owl",
  verdict: stands ? "accepted" : null,
  boxes,
});
const here = [jow, seat("owl", lead)];

const HUT = "hutroom1";
const NEST = "nestroom1";
const people = [jow, ann(true), seat("win")];
const room = (seq: number, by: string, id: string, names: string[], more: object = {}) => ev(seq, by, { op: "room.create", id, name: "", members: names.map((name) => ({ name, pk: `pk-${name}` })), ...more });
const answer = (seq: number, from: string, re: number, more: object = {}) => raw(seq, from, { kind: "msg", body: `answer ${seq}`, re: [re], ...more });
const hut = (more: Raw[], names = ["jow", "ann"]): Raw[] => [raw(1, "ann", { kind: "msg", body: "the plan", to: ["jow"], dm: true }), room(2, "jow", HUT, names, { dm: true }), ...more];

const asks = (seq: number, body: string, more: object = {}) => raw(seq, "ann", { kind: "ask", body, to: ["jow"], dm: true, ...more });
const checkFor = (seq: number, task: number) =>
  raw(seq, "win", { kind: "blocking", body: "ship it?", to: ["jow"], esc: true, choices: ["Ship it", "Not yet"], holds: [task], check: { phase: "pre-ship", decider: "jow", artifact: { kind: "run", id: "123" } } });
const inside = "an answer in a room for two stays in that room and";

const cases: Case[] = [
  { name: "the lead leaves", roster: [jow, seat("owl", { ...lead, active: false }), seat("win")], messages: [only, say(2, "owl"), say(3, "win"), gone(4, "owl"), say(5, "win")], refused: [3, 5], lead: null, left: { "pk-owl": 4 } },
  { name: "a post after leaving stays refused", roster: [jow, seat("owl", { ...lead, active: false })], messages: [only, say(2, "owl"), gone(3, "owl"), say(4, "owl"), gone(5, "owl", "jow")], refused: [4], lead: null, left: { "pk-owl": 3 } },
  { name: "the owner takes the lead's key away", roster: [jow, seat("owl", { ...lead, active: false })], messages: [only, say(2, "owl"), gone(3, "owl", "jow"), say(4, "owl")], refused: [4], lead: null, left: { "pk-owl": 3 } },
  { name: "the lead leaves without a word", roster: [jow, seat("owl", { ...lead, active: false }), seat("win")], messages: [only, say(2, "owl"), say(3, "win"), say(4, "owl"), say(5, "win")], refused: [3, 5], lead: null, left: { "pk-owl": 5 } },
  { name: "somebody without the right says the lead is gone", roster: [jow, seat("owl", { ...lead, active: false }), seat("win")], messages: [only, say(2, "owl"), gone(3, "owl", "win"), say(4, "win")], refused: [3, 4], lead: null, left: { "pk-owl": 4 } },
  { name: "handed on twice, all here", roster: [jow, seat("owl", lead), seat("win"), seat("fox")], messages: chain, refused: [7, 10], lead: "fox", home: "owl" },
  { name: "handed on twice, then the one in the middle leaves", roster: [jow, seat("owl", lead), seat("win", { active: false }), seat("fox")], messages: [...chain, gone(11, "win"), say(12, "fox"), say(13, "owl")], refused: [7, 10, 13], lead: "fox", home: "owl", left: { "pk-win": 11 } },
  { name: "handed on twice, then the one in the middle leaves without a word", roster: [jow, seat("owl", lead), seat("win", { active: false }), seat("fox")], messages: [...chain, say(12, "fox"), say(13, "owl")], refused: [7, 10, 13], lead: "fox", home: "owl", left: { "pk-win": 11 } },
  { name: "the one on duty leaves and the owner names the next", roster: [jow, seat("owl", lead), seat("win", { active: false }), seat("fox")], messages: [only, standby(2, "win"), standby(3, "fox"), duty(4, "jow", "win", 0), say(5, "win"), gone(6, "win"), say(7, "owl"), duty(8, "jow", "fox", 0), say(9, "fox"), say(10, "owl")], refused: [10], lead: "fox", home: "owl", left: { "pk-win": 6 } },
  { name: "the one on duty is gone without a word and the owner names the next", roster: [jow, seat("owl", lead), seat("win", { active: false }), seat("fox")], messages: [only, standby(2, "win"), standby(3, "fox"), duty(4, "jow", "win", 0), say(5, "win"), duty(7, "jow", "fox", 0), duty(8, "jow", "fox", 4), say(9, "fox")], refused: [7], lead: "fox", home: "owl", left: { "pk-win": 6 } },
  { name: "the owner took the duty from one that left without a word later", roster: [jow, seat("owl", lead), seat("win", { active: false }), seat("fox")], messages: [only, standby(2, "win"), standby(3, "fox"), duty(4, "jow", "win", 0), say(5, "win"), duty(6, "jow", "fox", 4), say(7, "fox")], refused: [], lead: "fox", home: "owl", left: { "pk-win": 8 } },
  { name: "the owner gave the duty back from one that left without a word later", roster: [jow, seat("owl", lead), seat("win", { active: false })], messages: [only, standby(2, "win"), duty(4, "jow", "win", 0), say(5, "win"), duty(6, "jow", "owl", 4), say(7, "owl")], refused: [], lead: "owl", left: { "pk-win": 8 } },
  { name: "nobody hands over to one that left", roster: [jow, seat("owl", lead), seat("win", { active: false })], messages: [only, standby(2, "win"), say(3, "win"), gone(4, "win"), duty(5, "owl", "win", 0), standby(6, "win"), say(7, "owl")], refused: [3, 5, 6], lead: "owl", left: { "pk-win": 4 } },
  { name: "one that left without a word is on duty until the log says it is gone", roster: [jow, seat("owl", lead), seat("win", { active: false })], messages: [only, standby(2, "win"), say(3, "win"), duty(5, "owl", "win", 0), standby(6, "win"), say(7, "owl"), gone(8, "win", "jow"), say(9, "owl"), duty(10, "jow", "win", 0)], refused: [3, 7, 10], lead: "owl", left: { "pk-win": 4 } },
  { name: "whoever is on duty keeps the duty when the owner signs their record again", roster: [jow, seat("owl", lead), seat("win"), seat("fox", { at: T + 60_000 })], messages: chain, refused: [7, 10], lead: "fox", home: "owl", joined: { "pk-fox": 0 } },
  { name: "the first of two leads keeps its place when the owner signs its record again", roster: [jow, seat("owl", { ...lead, at: T + 60_000 }), seat("win", lead)], messages: [only, say(2, "owl"), standby(3, "win"), duty(4, "owl", "win", 0), say(5, "win"), say(6, "owl")], refused: [6], lead: "win", home: "owl", joined: { "pk-owl": 0 } },
  { name: "with nobody on duty every lead posts", roster: [jow, seat("owl", { ...lead, active: false }), seat("fox", lead), seat("win")], messages: [only, say(2, "owl"), say(3, "fox"), say(4, "win"), say(5, "fox")], refused: [4], lead: "fox", left: { "pk-owl": 3 } },
  { name: "with somebody on duty no other lead posts", roster: [jow, seat("owl", lead), seat("fox", lead), seat("win")], messages: [only, standby(2, "win"), duty(3, "owl", "win", 0), say(4, "fox"), say(5, "win"), gone(6, "win"), say(7, "fox")], refused: [4], lead: "owl" },
  { name: "one let back in is no longer on duty", roster: [jow, seat("owl", lead), seat("win")], messages: [only, standby(2, "win"), duty(3, "jow", "win", 0), say(4, "win"), gone(5, "win"), say(6, "owl"), back(7, "win"), say(8, "win"), say(9, "owl"), duty(10, "owl", "win", 0), say(11, "win")], refused: [8], lead: "win", home: "owl" },
  { name: "a name used twice, the first one left without a word", roster: [jow, seat("owl", { ...lead, active: false }), seat("owl", { ...lead, pk: "pk-owl2", at: T + 3500 }), seat("win")], messages: [only, say(2, "owl"), standby(3, "win"), say(4, "owl", "pk-owl2"), ev(5, "owl", { op: "lead.duty", to: "win", from: 0, checkpoint: "the fence is half green" }, "pk-owl2"), say(6, "win"), say(7, "owl", "pk-owl2"), duty(8, "win", "owl", 5), say(9, "owl", "pk-owl2"), say(10, "owl")], refused: [7, 10], lead: "owl", left: { "pk-owl": 3 } },
  { name: "a second key under the name of the one on duty hands nothing over", roster: [jow, seat("owl", lead), seat("win", { active: false }), seat("win", { pk: "pk-win2", at: T + 5500 }), seat("fox")], messages: [only, standby(2, "win"), standby(3, "fox"), duty(4, "jow", "win", 0), say(5, "win"), ev(7, "win", { op: "lead.duty", to: "fox", from: 4, checkpoint: "the fence is half green" }, "pk-win2"), say(8, "win"), duty(9, "win", "fox", 4), say(10, "fox")], refused: [7], lead: "fox", home: "owl", left: { "pk-win": 11 } },
  { name: "of two keys under one name only the one on duty hands over", roster: [jow, seat("owl", lead), seat("win"), seat("win", { pk: "pk-win2" }), seat("fox")], messages: [only, standby(2, "win"), standby(3, "fox"), say(4, "owl"), duty(5, "jow", "win", 0), ev(6, "win", { op: "lead.duty", to: "fox", from: 5, checkpoint: "the fence is half green" }, "pk-win2"), duty(7, "win", "fox", 5), say(8, "fox")], refused: [6], lead: "fox", home: "owl" },
  { name: "the owner gives the duty back to the first lead still here, not to a later key under the name of one that left", roster: [jow, seat("owl", { ...lead, active: false }), seat("fox", lead), seat("owl", { ...lead, pk: "pk-owl2", at: T + 3500 }), seat("win")], messages: [only, say(2, "owl"), gone(3, "owl"), standby(4, "win"), duty(5, "jow", "win", 0), duty(6, "jow", "owl", 5), duty(7, "jow", "fox", 5), say(8, "fox"), say(9, "owl", "pk-owl2")], refused: [6, 9], lead: "fox", home: "fox", left: { "pk-owl": 3 } },
  { name: "of two keys under one name the lead shown goes by the later one that has spoken, also when the log is read again", roster: [jow, seat("owl", { ...lead, active: false }), seat("fox", lead), seat("owl", { ...lead, pk: "pk-owl2", at: T + 3500 })], messages: [only, say(2, "owl"), say(4, "owl", "pk-owl2"), say(5, "fox")], refused: [], lead: "fox", home: "fox", left: { "pk-owl": 3 } },
  { name: "a new key that hasn't spoken isn't shown as the lead that left without a word", roster: [jow, seat("owl", { ...lead, active: false }), seat("owl", { pk: "pk-owl2", at: T + 3500, persona: persona("builder") })], messages: [only, say(2, "owl")], refused: [], lead: null, home: null, left: { "pk-owl": 3 } },
  { name: "a new key that hasn't spoken isn't shown as the lead by role that left without a word", roster: [jow, seat("owl", { active: false }), seat("owl", { pk: "pk-owl2", at: T + 3500 })], messages: [only, role(2, "owl", "lead"), say(3, "owl")], refused: [], lead: null, home: null, left: { "pk-owl": 3 } },
  { name: "a refused word that somebody left changes nothing", roster: [jow, seat("owl", { ...lead, active: false }), seat("win"), seat("fox")], messages: [only, say(2, "owl"), gone(3, "owl"), ev(4, "jow", { op: "member.gone", member: "win", pk: "pk-owl" }), gone(5, "owl", "win"), gone(6, "fox", "win"), say(7, "win"), say(8, "owl"), standby(9, "owl"), standby(10, "fox")], refused: [4, 5, 6, 7, 8, 9], lead: null, left: { "pk-owl": 3 } },
  ...[true, false].flatMap((now): Case[] => {
    const eve = [jow, seat("owl", lead), seat("eve", { kind: "human", active: false, ...(now ? {} : { answersDecisions: true }) }), seat("eve", { kind: "human", pk: "pk-eve2", at: T + 4500, ...(now ? { answersDecisions: true } : {}) })];
    const ask = (seq: number) => raw(seq, "owl", { kind: "ask", body: "green or blue?", to: ["jow"], esc: true });
    const reply = (seq: number, re: number, pk?: string) => raw(seq, "eve", { kind: "msg", body: "green", re: [re] }, pk);
    return [
      { name: `an answer counts by the key that wrote it, and the name came back ${now ? "with" : "without"} the right to decide`, roster: eve, messages: [ask(1), ask(2), reply(3, 1), gone(4, "eve"), reply(5, 2, "pk-eve2")], refused: [], lead: "owl", left: { "pk-eve": 4 }, open: [now ? 1 : 2] },
      { name: `a spec is judged by the key that wrote, and the name came back ${now ? "with" : "without"} the right to decide`, roster: eve, messages: [raw(1, "jow", { kind: "msg", body: "paint the fence" }), ev(2, "owl", { op: "spec.set", ask: 1, text: "# Fence" }), ev(3, "eve", { op: "spec.approve", ask: 1, v: 2 }), gone(4, "eve"), ev(5, "eve", { op: "spec.approve", ask: 1, v: 2 }, "pk-eve2")], refused: [now ? 3 : 5], lead: "owl", left: { "pk-eve": 4 }, approved: "eve" },
    ];
  }),
  { name: "whoever takes the name of the one who asked doesn't judge the spec", roster: [jow, seat("owl", lead), seat("eve", { kind: "human", active: false, sponsor: { user: "u-eve", name: "Eve" } }), seat("eve", { kind: "human", pk: "pk-eve2", at: T + 3500, sponsor: { user: "u-other", name: "Eva" } }), seat("eve-phone", { kind: "human", sponsor: { user: "u-eve", name: "Eve" } })], messages: [raw(1, "eve", { kind: "msg", body: "paint the fence" }), ev(2, "owl", { op: "spec.set", ask: 1, text: "# Fence" }), gone(3, "eve"), ev(4, "eve", { op: "spec.approve", ask: 1, v: 2 }, "pk-eve2"), ev(5, "eve-phone", { op: "spec.approve", ask: 1, v: 2 })], refused: [4], lead: "owl", left: { "pk-eve": 3 }, approved: "eve-phone" },
  { name: "a right given later doesn't settle an answer from before", roster: [jow, seat("owl", lead), ann(true)], messages: [raw(1, "owl", { kind: "ask", body: "green or blue?", to: ["jow"], esc: true }), raw(2, "ann", { kind: "msg", body: "green", re: [1] }), ev(3, "jow", { op: "power.set", member: "ann", pk: "pk-ann", power: "answersDecisions", on: true, was: false })], refused: [], lead: "owl", decidedBefore: { "pk-ann": { seq: 3, on: false } }, open: [1] },
  { name: "a right taken away later leaves the answer from before", roster: [jow, seat("owl", lead), seat("ann", { kind: "human" })], messages: [raw(1, "owl", { kind: "ask", body: "green or blue?", to: ["jow"], esc: true }), raw(2, "ann", { kind: "msg", body: "green", re: [1] }), ev(3, "jow", { op: "power.set", member: "ann", pk: "pk-ann", power: "answersDecisions", on: false, was: true })], refused: [], lead: "owl", decidedBefore: { "pk-ann": { seq: 3, on: true } }, open: [] },
  { name: "on hold an agent says about itself alone that it leaves", roster: [jow, seat("owl", { ...lead, active: false }), seat("win")], messages: [only, ev(2, "jow", { op: "hold.set", on: true }), gone(3, "win", "owl"), gone(4, "owl"), say(5, "win")], refused: [3, 5], lead: null, left: { "pk-owl": 4 } },
  { name: "the role is taken away", roster: [jow, seat("owl", { persona: persona("builder") })], messages: [only, say(2, "owl"), right(3, "owl", false, true), say(4, "owl")], refused: [4], lead: null, personaBefore: { "pk-owl": { seq: 3, persona: persona("lead") } } },
  { name: "the role comes later", roster: [jow, seat("win", lead)], messages: [only, say(2, "win"), right(3, "win", true, false), say(4, "win")], refused: [2], lead: "win", personaBefore: { "pk-win": { seq: 3, persona: persona("builder") } } },
  { name: "the role goes from one to the other", roster: [jow, seat("owl", { persona: persona("builder") }), seat("win", lead)], messages: [only, say(2, "owl"), say(3, "win"), right(4, "owl", false, true), right(5, "win", true, false), say(6, "owl"), say(7, "win")], refused: [3, 6], lead: "win", personaBefore: { "pk-owl": { seq: 4, persona: persona("lead") }, "pk-win": { seq: 5, persona: persona("builder") } } },
  { name: "a new key under the same name, both lead", roster: [jow, seat("owl", { ...lead, active: false }), seat("owl", { ...lead, pk: "pk-owl2", at: T + 3500 })], messages: [only, say(2, "owl"), gone(3, "owl"), say(5, "owl", "pk-owl2")], refused: [], lead: "owl", left: { "pk-owl": 3 } },
  { name: "a new key under the lead's name never led", roster: [jow, seat("owl", { ...lead, active: false }), seat("owl", { pk: "pk-owl2", at: T + 3500, persona: persona("builder") })], messages: [only, say(2, "owl"), gone(3, "owl"), say(5, "owl", "pk-owl2")], refused: [5], lead: null, left: { "pk-owl": 3 } },
  { name: "the lead has the name of one that never led", roster: [jow, seat("owl", { active: false, persona: persona("builder") }), seat("owl", { ...lead, pk: "pk-owl2", at: T + 3500 })], messages: [only, say(2, "owl"), gone(3, "owl"), say(5, "owl", "pk-owl2")], refused: [2], lead: "owl", left: { "pk-owl": 3 } },
  { name: "a new key under the name of the one that was on duty", roster: [jow, seat("owl", lead), seat("win", { active: false }), seat("win", { pk: "pk-win2", at: T + 6500 })], messages: [only, standby(2, "win"), duty(3, "jow", "win", 0), say(4, "win"), say(5, "owl"), gone(6, "win"), say(8, "win", "pk-win2"), say(9, "owl")], refused: [5, 8], lead: "owl", left: { "pk-win": 6 } },
  { name: "the lead is let back in", roster: [jow, seat("owl", lead)], messages: [only, say(2, "owl"), gone(3, "owl", "jow"), say(4, "owl"), back(5, "owl"), say(6, "owl")], refused: [4], lead: "owl" },
  { name: "roles set by the owner, back and forth", roster: [jow, seat("owl"), seat("win")], messages: [only, say(2, "owl"), role(3, "win", "lead"), say(4, "owl"), say(5, "win"), role(6, "owl", "lead"), say(7, "owl"), say(8, "win"), role(9, "owl", null), say(10, "owl")], refused: [2, 4, 8, 10], lead: null },
  { name: "handed on, then the role of the one before is taken away", roster: [jow, seat("owl"), seat("win")], messages: [only, role(2, "owl", "lead"), say(3, "owl"), standby(4, "win"), duty(5, "jow", "win", 0), say(6, "win"), role(7, "owl", null), say(8, "win"), say(9, "owl")], refused: [9], lead: "win", home: null },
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
  rewritten("a box is unticked while an empty one above it loses its Windows line end", "- [ ]\r\n- [x] dry", "- [ ]\n- [ ] dry", false, [["dry", false]]),
  rewritten("a box is unticked while an empty one above it gets a Windows line end", "- [ ]\n- [x] dry", "- [ ]\r\n- [ ] dry", false, [["dry", false]]),
  rewritten("an empty box loses its Windows line end", "- [ ]\r\n- [x] dry", "- [ ]\n- [x] dry", true, [["dry", true]]),
  rewritten("an empty box gets a Windows line end", "- [ ]\n- [x] dry", "- [ ]\r\n- [x] dry", true, [["dry", true]]),
  rewritten("a box is unticked while an empty one above it loses a space", "- [ ] \n- [x] dry", "- [ ]\n- [ ] dry", false, [["dry", false]]),
  rewritten("a box is unticked while an empty one above it gets a space and a tick", "- [ ]\n- [x] dry", "- [x] \n- [ ] dry", false, [["", true], ["dry", false]]),
  rewritten("an empty box loses its space", "- [ ] \n- [x] dry", "- [ ]\n- [x] dry", true, [["dry", true]]),
  rewritten("blank lines above the boxes go", "\r\n \n- [ ] green\n- [x] dry", "- [ ] green\n- [x] dry", true, [["green", false], ["dry", true]]),
  rewritten("blank lines above the boxes go and a box is unticked", "\n\n- [x] green\n- [ ] dry", "- [ ] green\n- [x] dry", false, [["green", false], ["dry", true]]),
  rewritten("mixed line ends and an empty box at the end", "# Fence\r\n\n- [x] green\n- [ ] dry\r\n- [ ]\r", "# Fence\n\r\n- [x] green\r\n- [ ] dry\n- [ ]", true, [["green", true], ["dry", false]]),
  rewritten("a line with only a hash is no heading, whatever ends it", "## Done when\n#\n- [x] green", "## Done when\r\n#\r\n- [x] green", true, [["green", true]]),
  { name: "the lead can't close a spec with Windows line ends and an open box", roster: here, messages: spec39([write(4, "# Fence\r\n\r\n- [x] green\r\n- [ ] dry\r\n"), judge(5, "owl", "accepted", 4), write(6, "# Fence\r\n\r\n- [x] green\r\n- [x] dry\r\n"), judge(7, "owl", "accepted", 6)]), refused: [5], lead: "owl", verdict: "accepted", boxes: [["green", true], ["dry", true]] },
  { name: "the lead closes a spec in which a box with two Windows line ends is none", roster: here, messages: spec39([write(4, "# Fence\r\n\r\n- [ ] dry\r\r\n- [x] green"), judge(5, "owl", "accepted", 4)]), refused: [], lead: "owl", verdict: "accepted", boxes: [["green", true]] },
  { name: "an answer in a room for two stays in that room", roster: people, messages: hut([answer(3, "jow", 1, { room: HUT }), answer(4, "ann", 3), answer(5, "ann", 1)]), refused: [], lead: null, stands: [[1, "general", "dm", 1], [3, HUT, "main", 3], [4, HUT, "main", 3], [5, "general", "dm", 1]] },
  { name: "an answer in a room for two to a line of that room", roster: people, messages: hut([raw(3, "ann", { kind: "msg", body: "here", room: HUT }), answer(4, "jow", 3, { room: HUT })]), refused: [], lead: null, stands: [[3, HUT, "main", 3], [4, HUT, "main", 3]] },
  { name: "an answer in a members-only room to a line of the main chat, a task and another such room", roster: people, messages: [say(1, "ann"), ev(2, "jow", { op: "task.add", title: "fence" }), raw(3, "ann", { kind: "msg", body: "on it", task: 2 }), room(4, "jow", HUT, ["jow", "ann"]), room(5, "jow", NEST, ["jow", "ann"]), raw(6, "ann", { kind: "msg", body: "here", room: NEST }), answer(7, "jow", 1, { room: HUT }), answer(8, "jow", 3, { room: HUT }), answer(9, "jow", 6, { room: HUT }), answer(10, "jow", 3)], refused: [], lead: null, stands: [[7, HUT, "main", 7], [8, HUT, "task", 3], [9, HUT, "main", 9], [10, "general", "task", 3]] },
  { name: "an answer in a members-only room to a task stays in the task's thread, for that room alone", roster: people, messages: [ev(1, "jow", { op: "task.add", title: "fence" }), room(2, "jow", HUT, ["jow", "ann"]), answer(3, "jow", 1, { room: HUT }), answer(4, "ann", 3), answer(5, "win", 1), answer(6, "win", 3)], refused: [6], lead: null, stands: [[3, HUT, "task", 1], [4, HUT, "task", 1], [5, "general", "task", 1]] },
  { name: "an answer to a line of a members-only room stays there when it names an open one", roster: people, messages: [ev(1, "jow", { op: "room.create", id: "opsroom1", name: "ops" }), room(2, "jow", HUT, ["jow", "ann"]), raw(3, "ann", { kind: "msg", body: "here", room: HUT }), answer(4, "jow", 3, { room: "opsroom1" }), answer(5, "jow", 3, { room: "general" }), say(6, "ann"), answer(7, "jow", 6, { room: "opsroom1" })], refused: [], lead: null, stands: [[4, HUT, "main", 3], [5, HUT, "main", 3], [7, "general", "main", 6]] },
  { name: `${inside} leaves a question outside it open`, roster: people, messages: [asks(1, "green or blue?"), asks(2, "oil or paint?"), room(3, "jow", HUT, ["jow", "ann"], { dm: true }), answer(4, "jow", 1, { room: HUT })], refused: [], lead: null, open: [1, 2], stands: [[1, "general", "dm", 1], [4, HUT, "main", 4]] },
  { name: `${inside} settles nothing it doesn't answer`, roster: people, messages: [asks(1, "green or blue?"), room(2, "jow", HUT, ["jow", "ann"], { dm: true }), raw(3, "jow", { kind: "msg", body: "green", room: HUT }), answer(4, "ann", 1, { room: HUT })], refused: [], lead: null, open: [1], stands: [[3, HUT, "main", 3], [4, HUT, "main", 4]] },
  { name: `${inside} leaves a check outside it open`, roster: people, messages: [ev(1, "jow", { op: "task.add", title: "fence" }), room(2, "jow", HUT, ["jow", "ann"], { dm: true }), checkFor(3, 1), checkFor(4, 1), answer(5, "jow", 3, { room: HUT, body: "Ship it" })], refused: [], lead: null, open: [3, 4], checks: [[3, null, null], [4, null, null]], stands: [[5, HUT, "main", 5]] },
  { name: "nobody answers in a members-only room they aren't in", roster: people, messages: hut([answer(3, "win", 1, { room: HUT })]), refused: [3], lead: null, stands: [[1, "general", "dm", 1]] },
];

writeFileSync(join(import.meta.dir, "rules_39.json"), `${JSON.stringify({ now: T + 100_000, cases: cases.map((c) => ({ ...c, home: c.home === undefined ? c.lead : c.home })) })}\n`);
