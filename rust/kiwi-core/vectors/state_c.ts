// Writes state_c.json.gz: what the TypeScript task, place, room, spec, ask, check, reset,
// clock, landing-step and checkpoint-ask rules answer, over tricky text and over channel
// states folded from the recorded cases in fold.json.gz. tests/state_c_vectors.rs answers
// the same questions in Rust and must agree.
// Run from the repo root: bun rust/kiwi-core/vectors/state_c.ts
import { fold } from "../../../packages/core/src/state/fold.ts";
import type { ChannelState, Task } from "../../../packages/core/src/state/types.ts";
import { similarOpenTasks, titlesLookAlike, parseTaskId, openRound, verdictRefusal, landingRefusal, landingReopens, reviewClaimRefusal, reviewMoveRefusal, revisedOut } from "../../../packages/core/src/state/tasks.ts";
import { placeKey, placeFromKey, dmPlace, threadMembers, summarize, chooseThread, leadsTaskOf, inGeneral, longForGeneral, tasksAwaitingPeople, wentTo, repliedAt, notDirect } from "../../../packages/core/src/state/places.ts";
import { roomName, specRoom, findRoom } from "../../../packages/core/src/state/rooms.ts";
import { specTitleOf, specTitle, doneWhen, tickDoneWhen, changedSinceApproval, specStage, specQueue, freeAgents, onSpec, unansweredComments, closesOnItsOwn, taskSpecRefusal } from "../../../packages/core/src/state/specs.ts";
import { askOfMessage, askGroups, heldBy, handedTo, leadForAsk, leadHoldsFor, readHandedOver, handedOver, directThreadStart, askRefusal, openAsksOnWork, decidedOnWork } from "../../../packages/core/src/state/asks.ts";
import { noReviewer, resetLine, resetRefusal } from "../../../packages/core/src/state/reset.ts";
import { rolled, tick, timedStep, waitActive, nudge, wakeGot, partyOfKey, waitEndedBy } from "../../../packages/core/src/state/clocks.ts";
import { pausingStep, heldStep, runSight, stepEditRefusal, editSteps, stepObservations, landedRefusal, observedRefusal, migrateChecks, questionAnswered, type StepMark } from "../../../packages/core/src/state/landing-steps.ts";
import { checkpointAskFor, checkpointAskStatus, owedBy } from "../../../packages/core/src/state/checkpoint-asks.ts";
import { wellFormedSnapshot, snapshotLines } from "../../../packages/core/src/task-snapshot.ts";
import { prOfTask } from "../../../packages/core/src/prs.ts";
import type { StepEdit } from "../../../packages/core/src/steps.ts";
import type { CheckArtifact } from "../../../packages/core/src/checks.ts";

const json = (x: unknown): unknown => JSON.parse(JSON.stringify(x ?? null, (_k, v) => (v instanceof Map ? [...v.entries()] : v instanceof Set ? [...v] : v)));
const clone = <T>(x: T): T => structuredClone(x) as T;

// ---- text ----

const TITLES = [
  "Fix login on v2",
  "fix login on 2",
  "Fix the login page",
  "login page fix",
  "Ship v2.1 release",
  "Ship v2.2 release",
  "Ship 2.1 release",
  "RFC-12: rooms",
  "rfc12 rooms",
  "RFC 13 rooms",
  "Bump deps",
  "bump dependencies",
  "Add T7 handoff",
  "Add handoff for T7",
  "1.2a3 cleanup",
  "1.2 cleanup",
  "Kiwi desktop: dark mode",
  "Dark mode in kiwi desktop",
  "Dark mode",
  "a",
  "",
  "   ",
  "!!!",
  "Upgrade node-20 to node-22",
  "upgrade node20 to node22",
  "Upgrade node 22",
  "v1v2 thing",
  "x-1-2 test",
  "x12 test",
  "Release 2026-12-01",
  "Release 2026-12-02",
  "ÉCOLE accents ünïcode",
  "école accents unicode",
  "Port fold to Rust",
  "Port the fold to rust",
  "Port fold() to Rust — part 2",
  "Port fold to Rust part 3",
  "abc-def-ghi",
  "abcdefghi",
  "abcdefgh extra words here",
  "İstanbul v3 map",
  "istanbul 3 map",
];

const titles: [string, string, boolean][] = [];
for (const a of TITLES) for (const b of TITLES) titles.push([a, b, titlesLookAlike(a, b)]);

const IDS = ["T12", " t12 ", "#7", "7", "TT7", "T", "", "12a", "T-1", "T00", "#0012", "99999999999", "T1 2", "　T5　", "T١"];
const parse = IDS.map((s) => [s, parseTaskId(s)]);

const KEYS = ["main", "task:7", "task:", "task:07", "task:x", "dm:a~b", "dm:a~b~c", "dm:~b", "dm:a~", "dm:a b~c\nd", "Main", "task:1\n"];
const places = KEYS.map((k) => [k, placeFromKey(k), placeFromKey(k) ? placeKey(placeFromKey(k)!) : null]);
const dms = [["b", "a"], ["a", "b"], ["Zed", "abe"], ["é", "e"], ["😀", "￿"]].map(([a, b]) => [a, b, dmPlace(a!, b!)]);

const NAMES: unknown[] = ["general", "  Spaced   out  ", "tabs\tand\nnewlines", "​zero‍width", "a".repeat(60), "a😀".repeat(20), "ok\u0085next", 42, null, ["x"], " nbsp ", "x y"];
const rooms = NAMES.map((n) => [n, roomName(n)]);

const SPECS = [
  "# Dark mode\n\nMake it dark.\n\n## Done when\n- [ ] toggle in settings\n- [x] colors pass contrast\n\n## Notes\n- [ ] not counted",
  "no heading here\n- [ ] one\n* [X] two\n+ [ ]   three  ",
  "#Title without space\n#  Real title  \n",
  "## Not a title\n### DONE WHEN\n- [ ] a\n- [ ] b\n####### done\n- [ ] c",
  "# Done\n- [ ] x\n## done-when\n- [x] y",
  "  - [ ] indented\n-[ ] tight\n- [] empty\n- [ ]\n- [ ] \r\n- [x] crlf\r",
  "# T\n## Done whenever\n- [ ] w\n## Done.\n- [x] z",
  "",
  "#\t Tabbed title\t\n- [ ] Big Box\n- [ ] big box two",
  "# 中文 标题\n## Done when\n- [ ] 完成",
];
const WORDS = ["box", "big box", "toggle", "", "  ", "two", "C", "nothing here", "完成", "z"];
const specText = SPECS.map((text, i) => ({
  text,
  title: specTitleOf(text),
  titled: specTitle({ text, ask: 100 + i }, i % 3 === 0 ? undefined : i % 3 === 1 ? { words: `words ${i}` } : { goal: `goal ${i}`, words: "w" }),
  done: doneWhen(text),
  ticks: WORDS.map((w) => [w, tickDoneWhen(text, w, true), tickDoneWhen(text, w, false)]),
  changed: SPECS.map((other) => changedSinceApproval({ text, approved: { seq: 1, by: "x", at: 0, v: 1, text: other } })),
  room: specRoom(new Map(), { ask: 100 + i, text }, i % 2 ? { words: "the words", goal: undefined } as never : undefined, "jo", 5),
  roomTaken: specRoom(new Map([["r", { id: "r", name: specRoom(new Map(), { ask: 100 + i, text }, undefined, "jo", 5).name, createdBy: "x", at: 1 }]]), { ask: 100 + i, text }, undefined, "jo", 5),
}));

const HANDED_BODIES = [
  handedOver("coder", "  Should we ship?  ", { choices: ["A: yes", "B: no"], holds: ["T7", "#12"], decision: "taste", area: "ui" }),
  handedOver("coder", "Run the deploy", { step: { why: "needs a key", needsPerson: "only a person has it", do: ["open the vault", "copy it"], run: ["kiwi deploy"], expect: "green", links: ["https://x.y"] } }),
  handedOver("b", "q", {}),
  handedOver("b", "q", { decision: "nope" as never, area: " bad " }),
  "no blank line",
  "q\n\nHanded to you, the Lead: a\rb doesn't ask people. x",
  "q\n\nOptions:\n- a\nconstructor\nKind: intent\nHanded to you, the Lead: z doesn't ask people. Decide",
  "q\n\nA step for a person: w\nHanded to you, the Lead: a doesn't ask people. b doesn't ask people. c",
  "q\n\n\n\nHandled: x\nHanded to you, the Lead:  doesn't ask people. ",
];
const handed = HANDED_BODIES.map((b) => [b, readHandedOver(b)]);

const SNAPS: Record<string, unknown>[] = [
  { path: "/w", branch: "main", head: "a".repeat(40), subject: "s", dirty: [] },
  { path: "/w", branch: null, head: "0123456789abcdef".repeat(4), subject: "s", dirty: ["a", "b"], more: 3, base: { name: "main", ahead: 1, behind: 0 } },
  { path: "w", branch: "main", head: "a".repeat(40), subject: "s", dirty: [] },
  { path: "/w", head: "a".repeat(40), subject: "s", dirty: [] },
  { path: "/w", branch: "", head: "a".repeat(40), subject: "s", dirty: [] },
  { path: "/w", branch: "m", head: "A".repeat(40), subject: "s", dirty: [] },
  { path: "/w", branch: "m", head: "a".repeat(41), subject: "s", dirty: [] },
  { path: "/w", branch: "m", head: "a".repeat(40), subject: "s".repeat(201), dirty: [] },
  { path: "/w", branch: "m", head: "a".repeat(40), subject: "s", dirty: [""] },
  { path: "/w", branch: "m", head: "a".repeat(40), subject: "s", dirty: Array(21).fill("f") },
  { path: "/w", branch: "m", head: "a".repeat(40), subject: "s", dirty: [], more: 0 },
  { path: "/w", branch: "m", head: "a".repeat(40), subject: "s", dirty: [], more: 1.5 },
  { path: "/w", branch: "m", head: "a".repeat(40), subject: "s", dirty: [], more: null },
  { path: "/w", branch: "m", head: "a".repeat(40), subject: "s", dirty: [], base: [] },
  { path: "/w", branch: "m", head: "a".repeat(40), subject: "s", dirty: [], base: { name: "x", ahead: -1, behind: 0 } },
  { path: "/w", branch: "m", head: "a".repeat(40), subject: "s", dirty: [], base: null },
  { path: "/" + "p".repeat(500), branch: "m", head: "a".repeat(40), subject: "s", dirty: [] },
  { path: "/w", branch: "feature/​weird\nname", head: "abcdef0123456789".repeat(4).slice(0, 40), subject: "  multi\n line  subject ", dirty: ["src/a.ts", "x\ty"], more: 2, base: { name: "origin/main", ahead: 0, behind: 12 } },
];
const snapshots = SNAPS.map((s) => [s, wellFormedSnapshot(s), wellFormedSnapshot(s) ? snapshotLines(s as never) : null]);

// ---- states ----

type Case = { test: string; messages: never[]; roster: never; now: number; roomsFloor: never; guardFloor: never };
const dir = new URL("./", import.meta.url);
const cases = JSON.parse(new TextDecoder().decode(Bun.gunzipSync(await Bun.file(new URL("fold.json.gz", dir)).bytes()))) as Case[];

const QUIET = 20 * 60_000;
const noop = () => undefined;

function taskFacts(s: ChannelState, now: number, t: Task) {
  const head = s.head + 1;
  const open = openRound(t);
  const lead = s.lead ?? undefined;
  const owner = t.owner;
  const out: Record<string, unknown> = { id: t.id };
  out.rolled = [now, now + 3 * QUIET, t.createdAt].map((at) => json(rolled(s, t, at)));
  out.tick = [undefined, owner, lead, t.review].map((by) => {
    const c = clone(t);
    tick(s, c, { seq: head, at: now, ...(by !== undefined ? { by } : {}) });
    return json(c.clock);
  });
  out.timed = timedStep(t);
  out.waitActive = [now, now + 10 * QUIET].map((at) => waitActive(t, at));
  out.waitEnded = [owner, lead, "nobody"].map((by) => waitEndedBy(s, t, by ?? "x", now, lead));
  out.pause = [now, now + 10 * QUIET].map((at) => {
    const p = pausingStep(s.github, t, at);
    return p ? { kind: p.kind, step: p.step.id, ...(p.kind === "hold" ? { until: p.until, reason: p.reason } : { due: p.due, behind: p.behind }) } : null;
  });
  out.held = heldStep(t)?.id ?? null;
  out.sight = (t.steps ?? []).map((st) => runSight(s.github, t, st as never));
  out.similar = similarOpenTasks(s, t.title).map((x) => x.id);
  out.members = threadMembers(s, { kind: "task", task: t.id });
  out.noReviewer = noReviewer(s.members, t);
  out.verdict = [
    verdictRefusal(clone(t), "approved", { state: "done", round: open?.n ?? 1, ...(open?.at ? { at: ` ${open.at} ` } : {}) }, true, open),
    verdictRefusal(clone(t), "rejected", { state: "doing", round: open?.n ?? 1, at: "deadbeef" }, true, open),
    verdictRefusal(clone(t), "approved", { state: "done" }, false, open),
    verdictRefusal(clone(t), "rejected", { state: "doing", body: "review" }, true, open),
    verdictRefusal(clone(t), "approved", { state: "doing", round: 2 }, true, open),
    verdictRefusal(clone(t), "approved", { state: "done", round: 99 }, true, open),
    verdictRefusal(clone(t), "approved", { state: "done", round: 1 }, false, open),
  ];
  const evs = [{ state: "landing" }, { state: "done" }, { state: "done", verdict: "approved" as const }, { close: "x" }, { then: "merge" }, { then: "release:tag" }, { lander: null }, { lander: "z" }, { owner: "" }, { run: { id: "r2" } }];
  out.landing = evs.map((ev) => [landingRefusal(t, ev, { person: false, lead: false }), landingRefusal(t, ev, { person: true, lead: false }), landingReopens(clone(t), ev)]);
  out.claim = [owner ?? "x", "x", "reviewer"].map((who) => reviewClaimRefusal(t, who, who));
  out.claimOther = reviewClaimRefusal(t, "x", "y");
  out.move = [reviewMoveRefusal(t, { name: "x", person: false, lead: false }, "y"), reviewMoveRefusal(t, { name: "x", person: false, lead: false }, undefined), reviewMoveRefusal(t, { name: t.review ?? "q", person: false, lead: false }, null)];
  out.revised = [owner ?? "x", t.createdBy, "x"].map((who) => revisedOut(t, who, open));
  out.reset = [
    resetRefusal(s.members, t, { judging: true }, t.review ?? "x", t.review, t.state),
    resetRefusal(s.members, t, { claim: true, judging: false }, owner ?? "x", t.review, t.state),
    resetRefusal(s.members, t, { judging: false, review: ` ${t.review ?? "q"} ` }, "x", t.review, "review"),
  ];
  // Clock nudges and wakes, on a copy each.
  const clock = rolled(s, t, now);
  if (clock) {
    const party = partyOfKey(clock.key);
    const who = {
      agentQueue: (n: string) => s.members.get(n)?.kind === "agent",
      lead: () => lead,
      stands: (n: string) => (s.members.get(n)?.active ? n : undefined),
    };
    const nudges: unknown[] = [];
    for (const step of [0, 1, 2, 3] as const)
      for (const k of [0, 1, 2, 4, 30, 80])
        for (const by of [party === "@lead" ? (lead ?? "x") : party, "x"]) {
          const c = clone(t);
          const at = clock.at + k * QUIET + 1;
          const why = nudge(s, c, { mover: party, since: clock.seq, step, day: k > 40 ? 1 : 0, ...(k === 2 ? { wake: "none" as const } : {}) }, { seq: head, at, by }, who);
          nudges.push([step, k, by, why, json(c.clock)]);
          if (why === null && step === 1) {
            const w = clone(c);
            const got = wakeGot(s, w, { mover: party, since: clock.seq, got: "read" }, { seq: head + 1, at: at + 1, by });
            nudges.push(["wake", got, json(w.clock)]);
          }
        }
    const c = clone(t);
    nudges.push(["moved", nudge(s, c, { mover: party, since: clock.seq + 1, step: 1 }, { seq: head, at: now, by: "x" }, who)]);
    out.nudges = nudges;
  }
  // Step edits.
  const steps = t.steps ?? [];
  if (steps.length) {
    const sid = (steps.find((x) => x.progress.kind === "open") ?? steps[0])!.id;
    const last = steps.at(-1)!.id;
    const edits: StepEdit[] = [
      { kind: "skip", id: sid, why: "no" },
      { kind: "wait", id: sid, reason: "later", ms: 60_000 },
      { kind: "hold", id: sid, reason: "hold it" },
      { kind: "unhold", id: sid },
      { kind: "run", id: sid, run: "ci", expected: 600_000 },
      { kind: "run", id: sid, run: "ci" },
      { kind: "by", id: sid, by: null },
      { kind: "by", id: sid, by: "zed" },
      { kind: "move", id: sid },
      { kind: "move", id: last, before: sid },
      { kind: "remove", id: sid },
      { kind: "add", step: { words: "extra", by: "zed" }, before: sid },
      { kind: "add", step: { words: "timed", wait: { reason: "r", ms: 5000 } } },
      { kind: "skip", id: "s999", why: "x" },
    ];
    const notes: string[] = [];
    const mark: StepMark = { seq: head, by: "x", at: now, closed: (task) => notes.push(`closed T${task.id}`) };
    out.edits = edits.map((e) => {
      const refusals = [stepEditRefusal(t, e, { name: owner ?? "x", person: false, lead: false }), stepEditRefusal(t, e, { name: "x", person: true, lead: false })];
      if (refusals[1] !== null) return [refusals];
      const c = clone(t);
      notes.length = 0;
      editSteps(c, e, mark);
      return [refusals, json(c), [...notes]];
    });
  }
  // Landed and observed.
  const pr = prOfTask(s.github, s.branchPrefix, t);
  const artifacts: CheckArtifact[] = [{ kind: "run", id: t.run?.id ?? "r1" }, { kind: "npm", pkg: "pkg", version: "1.0.0" }];
  if (pr?.sha) artifacts.push({ kind: "pr", repo: pr.repo.toUpperCase(), pr: pr.number, sha: pr.sha }, { kind: "pr", repo: pr.repo, pr: pr.number + 1, sha: pr.sha });
  const view = { github: s.github, prOf: (x: Task) => prOfTask(s.github, s.branchPrefix, x) };
  out.landed = artifacts.map((a) => [a, landedRefusal(view, t, a), steps.map((st) => observedRefusal(view, t, st as never, a))]);
  return out;
}

function stateFacts(s: ChannelState, now: number) {
  const names = [...s.members.keys()];
  const head = s.head + 1;
  const out: Record<string, unknown> = {};
  out.tasks = [...s.tasks.values()].map((t) => taskFacts(s, now, t));
  out.free = freeAgents(s);
  out.queue = specQueue(s).map((x) => x.ask);
  out.specs = [...s.specs.values()].map((sp) => ({ ask: sp.ask, stage: specStage(s, sp), on: [...onSpec(s, sp.ask)], closes: closesOnItsOwn(s, sp as never), unanswered: names.map((n) => unansweredComments(sp, n)) }));
  out.awaiting = [...tasksAwaitingPeople(s)];
  const seqs = [...new Set([...s.placeOf.keys(), ...s.threadOf.keys(), ...s.askHeads.keys(), ...s.openAsks.map((m) => m.seq), 999_999])];
  out.askOf = seqs.map((q) => askOfMessage(s, q) ?? null);
  out.general = seqs.map((q) => inGeneral(s, q));
  out.dmStart = seqs.map((q) => directThreadStart(s, q));
  out.specRefusal = seqs.map((q) => taskSpecRefusal(s, { re: q }));
  out.askRefusal = names.flatMap((n) => [askRefusal(s, n, { re: seqs[0] }, "fix"), askRefusal(s, n, {}, "fix"), askRefusal(s, n, { re: 999_999 }, "fix")]);
  out.handedTo = names.map((n) => handedTo(s, n).map((h) => [h.ask.seq, h.handed]));
  out.leadFor = names.map((n) => leadForAsk(s, n));
  out.leadHolds = names.map((n) => leadHoldsFor(s, n));
  out.mainMembers = threadMembers(s, { kind: "main" });
  out.dmMembers = names.length > 1 ? threadMembers(s, dmPlace(names[0]!, names[1]!)) : [];
  out.cpFor = json(checkpointAskFor(s, (n) => n.length % 2 === 0));
  out.cpStatus = s.checkpointAsks.map((a) => checkpointAskStatus(s, a));
  out.owed = names.map((n) => {
    const o = owedBy(s, n, now);
    return o ? { ask: o.ask.seq, tasks: o.tasks, lead: o.lead } : null;
  });
  out.groups = askGroups(s, [...s.tasks.values()]).map((g) => [g.head?.id ?? null, g.tasks.map((t) => t.id)]);
  out.heldBy = s.openAsks.map((m) => heldBy(s, m));
  const holds = [...s.tasks.keys()];
  out.onWork = openAsksOnWork(s, holds).map((m) => m.seq);
  out.decided = decidedOnWork(s, s.openAsks as never, holds, 3).map((d) => [d.ask.seq, d.answer.seq]);
  out.resetLine = names.map((n) => resetLine(s, n));
  const view = { github: s.github, prOf: (x: Task) => prOfTask(s.github, s.branchPrefix, x), tasks: s.tasks };
  out.obs = stepObservations(view).map((o) => [o.task.id, o.step.id, o.artifact, o.key]);
  const bodies = ["", ...names.map((n) => `@${n} keep T${holds[0] ?? 1}`), names.map((n) => `@${n}`).join(" "), `@${names[0] ?? "x"} > quoted\nT${holds[1] ?? 2} next`, "x\n".repeat(7), "y".repeat(601)];
  out.leads = bodies.map((b) => leadsTaskOf(s, b) ?? null);
  out.choose = names.flatMap((me) =>
    bodies.slice(0, 3).flatMap((body) => [{ body }, { body, main: true }, { body, dm: names[1] ?? "x" }, { body, dm: names[1] ?? "x", direct: true }, { body, task: 5, room: "r" }, { body, room: "r" }, { body, reply: true }].map((a) => {
      const c = chooseThread(s, me, a);
      return [c, typeof c === "string" ? null : wentTo(c)];
    })),
  );
  out.long = names.flatMap((me) => bodies.map((b) => longForGeneral(s, me, b)));
  out.summarize = json(summarize(s.placeOf, s.tasks, s.trust, [[{ kind: "task", task: 999 }, 3, 1], [{ kind: "main" }, 2, 2]]));
  out.rooms = [...s.rooms.values()].map((r) => [r.name, findRoom(s, ` #${r.name.toUpperCase()} `)?.id ?? null, findRoom(s, r.id)?.id ?? null]);
  // Checks moved onto tasks again, and questions answered.
  const migrated = clone(s.tasks) as Map<number, Task>;
  migrateChecks(migrated, s.checks);
  out.migrated = [...migrated.values()].filter((t) => !Bun.deepEquals(json(t), json(s.tasks.get(t.id)))).map((t) => json(t));
  out.answered = s.openAsks.map((m) => {
    const tasks = clone(s.tasks) as Map<number, Task>;
    const mark: StepMark = { seq: head, by: "x", at: now, closed: noop };
    const ids = questionAnswered(tasks, m.seq, "A: yes", mark).map((t) => t.id);
    return [m.seq, ids, ids.map((id) => json(tasks.get(id)))];
  });
  return out;
}

function directFacts(s: ChannelState) {
  const names = [...s.members.keys()];
  const said = [...s.placeOf.keys()].slice(-2);
  const replied = names.slice(0, 2).flatMap((me) => [...said, 987654].map((seq) => repliedAt(s, me, seq)));
  const direct = names.slice(0, 2).flatMap((me) =>
    names.slice(0, 2).flatMap((name) => [
      ...[...said, 987654].map((re) => notDirect(s, me, name, { to: [name], re: [re], dm: true })),
      notDirect(s, me, name, { to: [name], re: said, dm: true }),
      notDirect(s, me, name, { to: [name], dm: true }),
      notDirect(s, me, name, { to: [name] }),
      notDirect(s, me, name, { to: [name], dm: true, task: 5 }),
      notDirect(s, me, name, { to: [name], dm: true, room: "r" }),
      notDirect(s, me, name, { dm: true }),
    ]),
  );
  const answering = names.flatMap((me) => [{ dm: names[1] ?? "x", reply: true }, { dm: names[1] ?? "x", direct: true, reply: true }].map((a) => chooseThread(s, me, a)));
  return { replied, direct, answering };
}

const file = Bun.file(new URL("state_c.json.gz", dir));
const recorded: { states: { case: number }[] } = (await file.exists()) ? JSON.parse(new TextDecoder().decode(Bun.gunzipSync(await file.bytes()))) : { states: [] };
const kept = new Set(recorded.states.map((s) => s.case));
const states: ({ case: number } & Record<string, unknown>)[] = [];
let budget = 0;
for (let i = 0; i < cases.length; i++) {
  const c = cases[i]!;
  let s: ChannelState;
  try {
    s = fold(structuredClone(c.messages), c.roster, c.now, c.roomsFloor, c.guardFloor);
  } catch {
    continue;
  }
  const interesting = s.tasks.size > 0 || s.specs.size > 0 || s.openAsks.length > 0 || s.checkpointAsks.length > 0;
  if (!interesting) continue;
  const facts = stateFacts(s, c.now);
  const text = JSON.stringify(facts);
  if (!kept.has(i) && budget + text.length > 14_800_000) continue;
  budget += text.length;
  states.push({ case: i, test: c.test, now: c.now, ...facts, ...directFacts(s) });
}

const found = new Set(states.map((s) => s.case));
const lost = [...kept].filter((id) => !found.has(id));
if (lost.length) throw new Error(`these recorded cases have nothing to record any more, so nothing was written: ${lost.join(", ")}`);

await Bun.write(new URL("state_c.json.gz", dir), Bun.gzipSync(new TextEncoder().encode(JSON.stringify({ titles, parse, places, dms, rooms, specText, handed, snapshots, states })), { level: 9 }));
console.log(`${titles.length} title pairs, ${states.length} states, ${budget} bytes of state facts`);
