// Writes state_b.json: what the TypeScript answers for the state rules ported in the
// second state batch (authors, leases, GitHub notes, same/tracked, keys and repos, branch
// and PR links, mentions, checkpoints, stages, permissions). The Rust test
// kiwi-core/tests/state_b_vectors.rs reads it and must answer the same.
// Run from the repo root: bun rust/kiwi-core/vectors/state_b.ts
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { changeTo, mentionsOf } from "../../../packages/core/src/changes.ts";
import { permissionChoices, wellFormedPermission, wellFormedPermReply, wellFormedSettled } from "../../../packages/core/src/permission.ts";
import { answersAsHuman, permissionAnswer, permissionReply } from "../../../packages/core/src/permission-answers.ts";
import { handoffUrl, type GithubNote } from "../../../packages/core/src/protocol.ts";
import { checksOf, landingWaits, prLinks, prOfTask, reviewStillRequired, taskOfBranch, taskPr } from "../../../packages/core/src/prs.ts";
import { recordedRuns, retiredHeads } from "../../../packages/core/src/review-check.ts";
import { evidenceOf, prLines, refText, stageOf, stageText } from "../../../packages/core/src/stage.ts";
import { packAuthors, unpackAuthors } from "../../../packages/core/src/state/authors.ts";
import { unnamedAsks, unnamedTasks } from "../../../packages/core/src/state/compact.ts";
import { keptOffDuty, newlyTicked } from "../../../packages/core/src/state/duty-notes.ts";
import { nextExpiry } from "../../../packages/core/src/state/expiry.ts";
import {
  addRelease,
  applyGithub,
  dropRelease,
  linkSafe,
  prChecks,
  prKey,
  releaseOf,
  repoKey,
  runKey,
  runStart,
  runsUnknownSince,
  shaKey,
  succeededBy,
  type GithubState,
} from "../../../packages/core/src/state/github.ts";
import { githubNews } from "../../../packages/core/src/state/github-news.ts";
import { handoverCheckpointRefusal, leadCheckpointKeyRefusal } from "../../../packages/core/src/state/lead.ts";
import { free, leftAt, nextIn, placeIn, settle, take } from "../../../packages/core/src/state/leases.ts";
import { bareAt, memberNamed, readsAsHandle } from "../../../packages/core/src/state/mentions.ts";
import { outsideRepos, reposOf } from "../../../packages/core/src/state/repos.ts";
import { same } from "../../../packages/core/src/state/same.ts";
import { heldBefore, inOrderOfHappening } from "../../../packages/core/src/state/times.ts";
import { mirrored, TrackedMap, unrecorded } from "../../../packages/core/src/state/tracked.ts";
import { inlineText } from "../../../packages/core/src/names.ts";

// A small seeded generator, so the vectors are the same on every run.
let seed = 0x5eed_b0b;
const rand = (): number => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const int = (n: number): number => Math.floor(rand() * n);
const pick = <T>(xs: readonly T[]): T => xs[int(xs.length)]!;
const maybe = <T>(x: T, p = 0.5): T | undefined => (rand() < p ? x : undefined);

// Maps as entries and Sets as arrays, the shape OMap and OSet read.
const json = (x: unknown): unknown => {
  if (x instanceof Map) return [...x.entries()].map(([k, v]) => [json(k), json(v)]);
  if (x instanceof Set) return [...x].map(json);
  if (Array.isArray(x)) return x.map(json);
  if (x && typeof x === "object") return Object.fromEntries(Object.entries(x).filter(([, v]) => v !== undefined).map(([k, v]) => [k, json(v)]));
  return x;
};

const out: Record<string, unknown> = {};

// ---- authors ----
{
  const cases: unknown[] = [];
  for (let c = 0; c < 26; c++) {
    const by = new Map<number, string>();
    let s = int(3);
    for (let i = 0, n = int(25); i < n; i++) {
      s += rand() < 0.6 ? 1 : 1 + int(6);
      by.set(s, pick(["mac", "jow", "ann", "b.o"]));
    }
    // Insertion order isn't sequence order: packing sorts.
    const shuffled = new Map([...by].sort(() => rand() - 0.5));
    const packed = packAuthors(shuffled);
    cases.push([json(shuffled), packed, unpackAuthors(packed)]);
  }
  const bad = [
    null,
    7,
    "x",
    [],
    { names: ["a"], runs: [1, 1] },
    { names: ["a"], runs: [0, 1, 0] },
    { names: ["a"], runs: [1, 1, 3] },
    { names: [1], runs: [] },
    { names: ["a"], runs: [1, 0, 0] },
    { names: ["a"], runs: [1, 1, -1] },
    { names: ["a"], runs: [1.5, 1, 0] },
    { names: ["a"], runs: [1, 1, 0, 2, 2, 0] },
    { names: ["a", "b"], runs: [3, 2, 1, 1, 1, 0] },
    { names: ["a"], runs: ["1", 1, 0] },
    { names: "a", runs: [] },
    { runs: [] },
    { names: [], runs: [] },
    { names: ["a"], runs: [1.0, 2, 0] },
  ];
  out.authors = { cases, bad: bad.map((b) => [b, unpackAuthors(b)]) };
}

// ---- leases ----
{
  const T0 = 1_700_000_000_000;
  const MIN = 60_000;
  const who = ["ann", "bob", "cat", "dan"];
  const cases: unknown[] = [];
  for (let c = 0; c < 25; c++) {
    const lease = { name: "build", holder: undefined as string | undefined, since: 0, until: 0, note: undefined as string | undefined, queue: [] as { name: string; ttl: number; joined: number; note?: string; task?: number }[] };
    const start = json(lease);
    let t = T0;
    const steps: unknown[] = [];
    for (let i = 0, n = 4 + int(10); i < n; i++) {
      t += pick([0, 1000, 5 * MIN, 30 * MIN, 61 * MIN, 3 * 60 * MIN]);
      const told: unknown[] = [];
      const left = (q: { name: string; task?: number }, at: number) => told.push([q.name, at, q.task ?? null]);
      const r = rand();
      let op: Record<string, unknown>;
      let result: unknown = null;
      if (r < 0.5) {
        op = { op: "take", who: pick(who), ttl: pick([10, 30, 120, 24 * 60]) * MIN, at: t, note: maybe(pick(["release", "deploy", ""])), task: maybe(pick([1, 2, 3])) };
        take(lease, op.who as string, op.ttl as number, t, op.note as string | undefined, op.task as number | undefined, left);
      } else if (r < 0.75) {
        op = { op: "free", who: pick(who), at: t, breaking: rand() < 0.3 };
        result = free(lease, op.who as string, t, op.breaking as boolean, left);
      } else if (r < 0.85) {
        op = { op: "settle", at: t };
        settle(lease, t, left);
      } else if (r < 0.9) {
        op = { op: "leftAt", who: pick(who), at: t + pick([0, 60 * MIN, 5 * 60 * MIN]) };
        result = leftAt(lease, op.who as string, op.at as number) ?? null;
      } else if (r < 0.95) {
        op = { op: "nextIn", at: t + pick([0, 2 * 60 * MIN]) };
        result = nextIn(lease, op.at as number) ?? null;
      } else {
        op = { op: "placeIn", who: pick(who) };
        result = placeIn(lease, op.who as string);
      }
      steps.push([json(op), json(lease), told, result]);
    }
    cases.push([start, steps]);
  }
  out.leases = cases;
}

// ---- github notes ----
const SHAS = ["a".repeat(40), "b".repeat(40), "abcdef1", "abc", "c".repeat(40)];
const fresh = (): GithubState => ({ prs: new Map(), checks: new Map(), issues: new Map(), rules: new Map(), releases: new Map(), runs: new Map(), runsSince: null, runsForgotten: null });
const randomNote = (): GithubNote => {
  const event = pick(["pull_request", "pull_request", "check_run", "workflow_run", "workflow_run", "issues", "push"] as const);
  const n: Record<string, unknown> = { event, repo: pick(["o/r", "O/R", "x/y"]), at: 1000 + int(1000) };
  const add = (k: string, v: unknown, p = 0.5) => {
    if (rand() < p) n[k] = v;
  };
  add("number", pick([0, 1, 2, 3]), 0.8);
  add("title", pick(["", "One", "Two", "job-1", "2"]));
  add("url", pick(["https://github.com/o/r/pull/1", "", "javascript:x"]), 0.3);
  add("state", pick(["open", "closed", "weird"]));
  add("merged", rand() < 0.4, 0.4);
  add("additions", int(50), 0.2);
  add("deletions", int(50), 0.2);
  add("files", int(5), 0.2);
  add("run", pick([0, 1, 2, 3]), 0.6);
  add("attempt", pick([0, 1, 2, 3]), 0.4);
  add("branch", pick(["T1", "T2", "main", ""]), 0.5);
  add("sha", pick(SHAS), 0.7);
  add("merge", pick([SHAS[0], SHAS[2], ""]), 0.3);
  add("name", pick(["ci", "CI", "kiwi/review", ""]), 0.7);
  add("status", pick(["queued", "in_progress", "completed", ""]), 0.5);
  add("conclusion", pick(["success", "failure", ""]), 0.5);
  add("reason", pick(["completed", "not_planned", ""]), 0.3);
  add("by", pick(["ann", "bob", ""]), 0.4);
  add("happened", 500 + int(1000), 0.5);
  add("started", 100 + int(1000), event === "workflow_run" ? 0.9 : 0.2);
  return n as unknown as GithubNote;
};
{
  const cases: unknown[] = [];
  for (let c = 0; c < 25; c++) {
    const g = fresh();
    const batches: unknown[] = [];
    let seq = 1 + int(5);
    for (let b = 0, nb = 2 + int(5); b < nb; b++) {
      const notes = Array.from({ length: 1 + int(4) }, randomNote);
      const news = githubNews(g, notes).map((x) => notes.indexOf(x));
      applyGithub(g, notes, seq);
      batches.push([notes, seq, news]);
      seq += 1 + int(3);
    }
    const queries: unknown[] = [];
    for (const pr of g.prs.values()) queries.push(["prChecks", json(pr), json(prChecks(g, pr))]);
    for (const id of ["job-1", "1", "2", "One", "x"]) for (const since of [0, 300, 900]) queries.push(["runStart", id, since, json(runStart(g, id, since) ?? null)]);
    for (const checks of g.checks.values())
      for (const check of checks.values()) for (const run of [1, 2, 3]) for (const x of [700, 2000]) queries.push(["succeededBy", json(check), run, x, succeededBy(check, run, x)]);
    for (const [id, createdRts] of [
      [1, undefined],
      [3, 50],
      [9, 2000],
      [0, 100],
    ] as const)
      queries.push(["runsUnknownSince", id, createdRts ?? null, runsUnknownSince(g, { id, ...(createdRts !== undefined ? { createdRts } : {}) })]);
    cases.push([batches, json(g), queries]);
  }
  out.github = cases;

  // Past the caps: the oldest heads and runs are forgotten.
  const g = fresh();
  const many: GithubNote[] = [];
  for (let i = 0; i < 320; i++) many.push({ event: "check_run", repo: "o/r", sha: i.toString(16).padStart(40, "0"), name: "ci", at: i });
  for (let i = 0; i < 510; i++) many.push({ event: "workflow_run", repo: i % 2 ? "o/r" : "O/R", run: i + 1, started: 1000 - i, at: i });
  applyGithub(g, many, 7);
  const ends = (keys: string[]) => [keys.length, keys.slice(0, 3), keys.slice(-3)];
  out.githubCaps = [ends([...g.checks.keys()]), ends([...g.runs.keys()]), g.runsSince, g.runsForgotten];

  // The GitHub sync test: news is what's new or different.
  const h = fresh();
  h.prs.set(prKey("o/r", 1), { repo: "o/r", number: 1, title: "One", state: "merged", at: 1, seq: 1 });
  h.prs.set(prKey("o/r", 2), { repo: "o/r", number: 2, title: "Two", state: "open", sha: "a".repeat(40), at: 1, seq: 1 });
  h.issues.set(prKey("o/r", 3), { repo: "o/r", number: 3, title: "Three", state: "open", at: 1, seq: 1 });
  h.checks.set(`o/r@${"a".repeat(40)}`, new Map([["ci", { name: "ci", status: "completed", conclusion: "success", run: 5, at: 1 }]]));
  out.githubNewsState = json(h);
}

// ---- which attempt passed by when ----
{
  const g = fresh();
  const sha = "a".repeat(40);
  const ci = (over: Partial<GithubNote>): GithubNote => ({ event: "check_run", repo: "o/r", sha, name: "ci", at: 1, ...over });
  applyGithub(
    g,
    [
      ci({ run: 5, status: "in_progress", happened: 100 }),
      ci({ run: 5, status: "completed", conclusion: "success", happened: 500 }),
      ci({ run: 5, attempt: 2, status: "in_progress", happened: 800 }),
      ci({ run: 5, attempt: 2, status: "completed", conclusion: "failure", happened: 900 }),
      ci({ run: 4, status: "completed", conclusion: "success", happened: 50 }),
    ],
    1,
  );
  const checks = [
    { name: "ci", at: 1, run: 5, conclusion: "success", completedAt: 900 },
    { name: "ci", at: 1, run: 5, attempt: 2, conclusion: "success", completedAt: 900 },
    { name: "ci", at: 1, run: 5, conclusion: "success" },
    { name: "ci", at: 1, run: 5, conclusion: "failure", completedAt: 900 },
    { name: "ci", at: 1 },
    { name: "ci", at: 1, attempts: [{ run: 4, attempt: 1, conclusion: "success", completed: 300 }, { run: 5, attempt: 1, started: 600 }] },
    g.checks.get(shaKey("o/r", sha))!.get("ci")!,
  ];
  out.succeededBy = checks.flatMap((check) => [4, 5].flatMap((run) => [400, 700, 850, 1000].map((x) => [check, run, x, succeededBy(check, run, x)])));
}

// ---- releases ----
{
  const cases: unknown[] = [];
  for (let c = 0; c < 6; c++) {
    const g = { releases: new Map() };
    const ops: unknown[] = [];
    for (let i = 0, n = 5 + int(40); i < n; i++) {
      if (rand() < 0.8) {
        const r = { repo: pick(["o/r", "O/R", "x/y"]), tag: `v${int(40)}`, at: int(100), shas: [pick(SHAS)], prs: [int(4)], seq: i };
        addRelease(g, r);
        ops.push(["add", r]);
      } else {
        const repo = pick(["o/r", "x/y"]);
        const tag = `v${int(40)}`;
        dropRelease(g, repo, tag);
        ops.push(["drop", repo, tag]);
      }
    }
    const of: unknown[] = [];
    for (const number of [0, 1, 2, 3])
      for (const state of ["open", "merged"] as const)
        for (const merge of [undefined, SHAS[0], SHAS[0]!.slice(0, 7), "abc"]) {
          const pr = { repo: pick(["o/r", "O/R", "x/y"]), number, state, at: 1, seq: 1, ...(merge ? { merge } : {}) };
          of.push([pr, releaseOf({ ...fresh(), releases: g.releases }, pr)?.tag ?? null]);
        }
    cases.push([ops, json(g.releases), of]);
  }
  out.releases = cases;
}

// ---- same ----
type Tagged = unknown;
const tag = (x: unknown): Tagged => {
  if (x === undefined) return { $undef: 1 };
  if (typeof x === "number" && Number.isNaN(x)) return { $nan: 1 };
  if (x instanceof Map) return { $map: [...x.entries()].map(([k, v]) => [tag(k), tag(v)]) };
  if (x instanceof Set) return { $set: [...x].map(tag) };
  if (x instanceof Date) return { $other: "Date" };
  if (Array.isArray(x)) return x.map(tag);
  if (x && typeof x === "object") return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, tag(v)]));
  return x;
};
const randomValue = (depth: number): unknown => {
  const r = int(depth > 2 ? 6 : 11);
  switch (r) {
    case 0:
      return int(4);
    case 1:
      return pick(["a", "b", ""]);
    case 2:
      return pick([true, false, null, undefined, NaN, 0, -0]);
    case 3:
      return pick([1, 1.5]);
    case 4:
      return pick([null, "x"]);
    case 5:
      return new Date(0);
    case 6:
    case 7:
      return Array.from({ length: int(3) }, () => randomValue(depth + 1));
    case 8: {
      const o: Record<string, unknown> = {};
      for (let i = 0, n = int(4); i < n; i++) o[pick(["a", "b", "c", "d"])] = randomValue(depth + 1);
      return o;
    }
    case 9:
      return new Map(Array.from({ length: int(3) }, () => [pick([1, 2, "k"]), randomValue(depth + 1)]));
    default:
      return new Set(Array.from({ length: int(3) }, () => randomValue(depth + 1)));
  }
};
const copy = (x: unknown, mutate: boolean): unknown => {
  const change = mutate && rand() < 0.25;
  if (change) return randomValue(2);
  if (x instanceof Map) {
    const entries = [...x.entries()].map(([k, v]) => [k, copy(v, mutate)] as const);
    if (mutate && rand() < 0.2) entries.reverse();
    return new Map(entries);
  }
  if (x instanceof Set) return new Set([...x].map((v) => copy(v, mutate)));
  if (x instanceof Date) return new Date(x.getTime());
  if (Array.isArray(x)) return x.map((v) => copy(v, mutate));
  if (x && typeof x === "object") {
    const entries = Object.entries(x).map(([k, v]) => [k, copy(v, mutate)] as const);
    if (rand() < 0.5) entries.reverse();
    if (mutate && rand() < 0.15) entries.pop();
    return Object.fromEntries(entries);
  }
  return x;
};
{
  const cases: unknown[] = [];
  const leaf = (a: object, b: object): boolean | undefined => (Array.isArray(a) && Array.isArray(b) ? a.length === b.length : undefined);
  for (let c = 0; c < 400; c++) {
    const a = randomValue(0);
    const b = copy(a, rand() < 0.5);
    cases.push([tag(a), tag(b), same(a, b), same(a, b, leaf)]);
  }
  out.same = cases;
}

// ---- tracked ----
{
  const cases: unknown[] = [];
  for (let c = 0; c < 80; c++) {
    const prev = new Map<number, { v: number }>();
    for (let i = 0, n = int(5); i < n; i++) prev.set(1 + int(6), { v: int(3) });
    const draft = new TrackedMap<number, { v: number }>([...prev].map(([k, v]) => [k, structuredClone(v)]));
    const ops: unknown[] = [];
    for (let i = 0, n = int(6); i < n; i++) {
      const k = 1 + int(6);
      const r = rand();
      if (r < 0.2) {
        draft.get(k);
        ops.push(["get", k]);
      } else if (r < 0.35) {
        const v = int(3);
        draft.set(k, { v });
        ops.push(["set", k, v]);
      } else if (r < 0.5) {
        draft.delete(k);
        ops.push(["delete", k]);
      } else if (r < 0.6) {
        const got = draft.get(k);
        const v = int(3);
        if (got) got.v = v;
        ops.push(["change", k, v]);
      } else if (r < 0.72) {
        const got = draft.peek(k);
        const v = int(3);
        if (got) got.v = v;
        ops.push(["quiet", k, v]);
      } else if (r < 0.78) {
        [...draft.values()];
        ops.push(["values"]);
      } else if (r < 0.82) {
        draft.clear();
        ops.push(["clear"]);
      } else if (r < 0.9) {
        draft.has(k);
        [...draft.keys()];
        ops.push(["has", k]);
      } else {
        draft.rest();
        ops.push(["rest"]);
      }
    }
    const withPrev = rand() < 0.85;
    const m = mirrored(draft, withPrev ? prev : null);
    cases.push([json(prev), ops, withPrev, json(m), m === prev, unrecorded(draft, prev)]);
  }
  out.tracked = cases;
}

// ---- keys, repos ----
{
  const repos = ["o/r", "O/R", "Ojow/Channels", "ÄB/Çd", "a_b.c-d/E.F"];
  out.keys = repos.flatMap((r) => [7, 0, 12345].map((n) => [r, n, prKey(r, n), shaKey(r, "AbC"), runKey(r, n), repoKey(r)]));
  const lists: unknown[][] = [
    ["ojow/channels", "ojow/site", "OJOW/channels"],
    [" a/b ", "a/b", "A/B\n", 7, null, "bad", "a/b/c", "", "x".repeat(101) + "/y", "x".repeat(100) + "/y"],
    Array.from({ length: 25 }, (_, i) => `o/r${i}`),
    [" o/r　", "o/r"],
    ["o/r ", "o /r", "o/r$"],
  ];
  out.repos = lists.map((l) => [l, reposOf(l)]);
  const cards = [undefined, {}, { repo: "" }, { repo: "Ojow/Channels" }, { repo: "someone/else" }];
  out.outside = [[], ["ojow/channels"], ["OJOW/CHANNELS", "x/y"]].flatMap((rs) => cards.map((card) => [rs, card ?? null, outsideRepos({ repos: rs }, card)]));
}

// ---- branches and PR links ----
{
  const branches = ["T72-branch-prs", "bus/T11-voice-desktop", "grok1/t101-daemon-sigterm", "T5", "main", "T5x-thing", "fix-T5", "feature/KW-12-login", "kw-12", "t.5-x", "tx5-x", "T1234567890", "T123456789", "T123456789-x", "a/b/T5", "a.b-c/T5.", "T05_", "T", "/T5", "T5/", "T 5", "t5", "feature/T7-x", "ÄT5", "x/ä5"];
  const prefixes = [null, "", "T", "t", "KW-", "feature/KW-", "t.", "a/", "Ä", "ä", "(", "x/"];
  out.branches = branches.flatMap((b) => prefixes.map((p) => [b, p, taskOfBranch(b, p)]));
  const texts = [
    "see https://github.com/o/r/pull/49 and https://github.com/o/r/pull/49 again",
    "https://github.com/O.r-g/re_po/pull/007 https://github.com/a/b/pull/ https://github.com/a/pull/3",
    "xhttps://github.com/a/b/pull/12x https://github.com/a/b/pull/12/files",
    "https://github.com//b/pull/1 https://github.com/a/b/pulls/1 https://github.com/a/b/pull/99999999999",
    "https://github.com/https://github.com/a/b/pull/5",
    "nothing here",
  ];
  out.prLinks = texts.map((t) => [t, prLinks(t)]);
}

// ---- mentions ----
{
  const bodies = [
    "@Mac deploy, cc @ann.",
    "mail a@b.c or x/@y or @@z",
    "> @quoted\n@real",
    "  \t> @q2\r\n@r2 > @q3 @r3",
    "@a-@b (@c_d-)",
    "@x. @y_ @z- end",
    "hi @Ann.B-c_D. and @1 @-x @_y",
    "😀@ann é@bob @ann",
    "@a@b @c/d @e.f",
    "",
    "> only quoted @x",
  ];
  out.mentions = bodies.map((b) => [b, [...mentionsOf(b)]]);
  out.changeTo = bodies.flatMap((body) =>
    [undefined, ["ann", "*", "mac"], []].map((to) => {
      const m = { from: "mac", body, ...(to ? { to } : {}) };
      return [m, changeTo(m)];
    }),
  );
  const texts = ["hi @ann", "x?=@ann", "@ann@b", "@ann._/x", "@ann.", "a:@ann", "&@ann", "#@ann", "😀@ann", "@ann-@", "@ann"];
  out.bareAt = texts.flatMap((t) => {
    const s = t.indexOf("@ann");
    return [
      [t, s, s + 4, bareAt(t, s, s + 4)],
      [t, 0, t.length, bareAt(t, 0, t.length)],
      [t, 0, 0, bareAt(t, 0, 0)],
    ];
  });
  const known: Record<string, string> = { ann: "Ann", "ann.b": "Ann B", "b-": "B" };
  out.memberNamed = ["ann", "ann.", "ann..", "ann.b", "ann.b_", "annx", "b--", "b-", "-", ""].map((raw) => [raw, memberNamed(raw, (n) => known[n])]);
  out.readsAsHandle = [
    ["ann", "Ann"],
    ["ann.b", "Ann"],
    ["ann.b", "ann.b"],
    ["a_b", "x"],
    ["a-b", "y"],
  ].map(([n, l]) => [n, l, readsAsHandle(n!, l!)]);
}

// ---- compaction, checkpoints, duty notes ----
const baseTask = (id: number, state: string, extra: Record<string, unknown> = {}) => ({
  id,
  title: `task ${id}`,
  state,
  createdBy: "jow",
  createdAt: id * 1000,
  updatedAt: id * 1000,
  notes: [],
  workedBy: [],
  rounds: [],
  ...extra,
});
{
  const cases: unknown[] = [];
  const summaries = ["nothing named", "T1 T2 T3 T4 T5", "T1, T2a, xT3, (T4) T5_", "#11 #12 and T3", "T03 #012", "T1#11T2 #13x", "", "   ", "T99999999999999999999 #1"];
  for (let c = 0; c < 15; c++) {
    const tasks = Array.from({ length: 1 + int(6) }, (_, i) => baseTask(i + 1, pick(["todo", "doing", "review", "landing", "done"]), rand() < 0.2 ? { archived: true } : {}));
    const asks = Array.from({ length: int(3) }, () => 10 + int(4));
    const summary = rand() < 0.7 ? pick(summaries) : `${tasks.map((t) => (rand() < 0.7 ? `T${t.id}` : "")).join(" ")} ${asks.map((a) => (rand() < 0.7 ? `#${a}` : "")).join(" ")}`;
    cases.push([
      summary,
      tasks,
      asks,
      unnamedTasks(summary, tasks as never),
      unnamedAsks(summary, asks.map((seq) => ({ seq }))),
      handoverCheckpointRefusal(summary, tasks as never, asks.map((seq) => ({ seq }))),
      handoverCheckpointRefusal(summary, tasks as never, asks.map((seq) => ({ seq })), new Set(["todo", "doing", "review", "landing"])),
    ]);
  }
  for (const text of [undefined, "x".repeat(4000), "x".repeat(4001), "😀".repeat(2001)]) cases.push([text ?? null, [], [], null, null, handoverCheckpointRefusal(text, [], []), null]);
  out.checkpoints = cases;
  out.checkpointKeys = ["lead checkpoint/ann", "lead checkpoint/", "lead checkpoint/bob", "other", "lead checkpoint"].flatMap((key) =>
    ["ann", ""].flatMap((from) => [undefined, 0, 60].map((ttl) => [key, from, ttl ?? null, leadCheckpointKeyRefusal(key, from, ttl)])),
  );
  const docs = ["", "- [ ] one\n- [x] two\n", "- [x] one\n  - [X]   two  \n- [x] three\n- [x] three\n-[x] four", "\t- [x] a\r\n- [x]b\n - [x]  c　", "- [x]\n- [x] two"];
  out.ticked = docs.flatMap((b) => docs.map((a) => [b, a, newlyTicked(b, a)]));
  const notes = [
    { kind: "answer", ask: 3, by: "ann", seq: 4, said: "yes" },
    { kind: "hold", task: 1, step: "s1", by: "ann", seq: 6, reason: "wait" },
    { kind: "unhold", task: 1, step: "s1", by: "ann", seq: 8 },
    { kind: "ticked", ask: 3, boxes: 2, seq: 9 },
    { kind: "closed", task: 1, title: "x", seq: 12 },
  ];
  out.offDuty = [new Map<string, number>(), new Map([["ann", 7]]), new Map([["ann", 9], ["bob", 5]]), new Map([["x", 20]])].map((left) => [json(left), notes, keptOffDuty(left, notes as never)]);
}

// ---- inline text and links ----
{
  const texts = [" a​b\n\tc ", "abcdef", "😀😀😀", "a 　b", "x".repeat(130), "‮evil", "", "a😀b"];
  // A cut through a surrogate pair leaves half of it, which Rust text can't hold (js::slice_to).
  out.inlineText = texts.flatMap((t) => [1, 4, 5, 60, 120].map((max) => [t, max, inlineText(t, max)])).filter(([, , got]) => (got as string).isWellFormed());
  const urls = [
    "https://github.com/o/r/pull/7",
    "http://github.com/o/r/pull/7",
    "javascript:alert(1)",
    "HTTPS://Example.COM/a?b#c",
    "https://u:p@example.com/x",
    "https://u@example.com/x",
    "https://@example.com/x",
    "https://:@example.com/x",
    "https://example.com:443/x",
    "https://example.com:65536/x",
    "https://example.com:/x",
    "https://example.com:8a/x",
    "https:example.com",
    "https:///example.com",
    "https:\\\\example.com\\x",
    "https://",
    "https://exa mple.com",
    "https://example.com/a b",
    "https://1.2.3.4/",
    "https://1.2.3.256/",
    "https://0x7f.1/",
    "https://999999999999/",
    "https://4294967295/",
    "https://4294967296/",
    "https://1.2.3.4.5/",
    "https://a.1/",
    "https://1.a/",
    "https://[::1]/",
    "https://[::1]:8080/",
    "https://[1:2:3:4:5:6:7:8]/",
    "https://[1:2:3:4:5:6:7:8:9]/",
    "https://[::ffff:1.2.3.4]/",
    "https://[zz::1]/",
    "https://exa<mple.com/",
    "https://exa%41mple.com/",
    "https://exa%2fmple.com/",
    "https://bücher.de/",
    "https://example.com/​",
    "https://example.com/ ",
    "https://example.com/" + "a".repeat(2030),
    "https://example.com/" + "a".repeat(2029),
    "",
    "ftp://example.com/",
    "https://example.com?x",
    "https://example.com#x",
    "https://a..b/",
    "https://.example.com./",
  ];
  out.handoffUrl = urls.map((u) => [u, handoffUrl(u)]);
  out.linkSafe = urls.map((url) => {
    const pr = { repo: "o/r", number: 1, state: "open", at: 1, seq: 1, url };
    return [pr, linkSafe(pr)];
  });
}

// ---- permissions on the wire ----
{
  const NONCE = "n0nce_ABCDEF12";
  const good = { tool: "Bash", command: "rm -rf dist", cwd: "/w", nonce: NONCE, expiresAt: 1_800_000_000_000, canAllow: true };
  const shapes: unknown[] = [
    good,
    { ...good, call: "toolu_01ABC" },
    { ...good, secret: "x" },
    { ...good, nonce: "short" },
    { ...good, nonce: "has space here" },
    { ...good, nonce: "x".repeat(64) },
    { ...good, nonce: "x".repeat(65) },
    { ...good, command: "x".repeat(2_000) },
    { ...good, command: "x".repeat(2_001) },
    { ...good, command: "   " },
    { ...good, command: "a\tb\nc" },
    { ...good, command: "a\rb" },
    { ...good, command: "ls ‮" },
    { ...good, expiresAt: 9e15 },
    { ...good, expiresAt: 8.64e15 },
    { ...good, expiresAt: -8.64e15 },
    { ...good, expiresAt: 1.5 },
    { ...good, expiresAt: "1" },
    { ...good, canAllow: "yes" },
    { ...good, sandbox: "off" },
    { ...good, sandbox: "off", canAllow: false },
    { ...good, sandbox: "on", canAllow: false },
    { ...good, background: true },
    { ...good, background: false },
    { ...good, command: undefined, paths: ["/a"] },
    { ...good, command: undefined, paths: ["/a"], content: "x" },
    { ...good, command: undefined, paths: [], content: "x" },
    { ...good, command: undefined, paths: Array.from({ length: 21 }, () => "/a"), content: "x" },
    { ...good, command: undefined, paths: ["/a\n"], content: "x" },
    { ...good, tool: "Edit", command: undefined, paths: ["/a"], content: "x" },
    { ...good, tool: "Edit", command: undefined, paths: ["/a"], content: "x", replaced: "y" },
    { ...good, tool: "Edit", command: undefined, paths: ["/a"], content: "x\r\n\ty", replaced: "", replaceAll: true },
    { ...good, tool: "Edit", command: undefined, paths: ["/a"], content: "x", replaced: "y", replaceAll: false },
    { ...good, content: "x".repeat(4001) },
    { ...good, content: "\u000b" },
    { ...good, command: undefined, mcp: { server: "a", tool: "b", args: ["c"] } },
    { ...good, command: undefined, mcp: { server: "a", tool: "b", args: ["c"], values: ["1"] } },
    { ...good, canAllow: false, mcp: { server: "a", tool: "b", args: ["c"], values: [] } },
    { ...good, canAllow: false, mcp: { server: "a", tool: "b", args: [], extra: 1 } },
    { ...good, canAllow: false, mcp: { server: "a", tool: "b", args: ["c"] } },
    { ...good, canAllow: false, mcp: { server: "a", tool: "b", args: ["c", "d"], values: ["x".repeat(1000), "y".repeat(1001)] } },
    { ...good, canAllow: false, mcp: { server: "", tool: "b", args: [] } },
    { ...good, canAllow: false, mcp: { server: "a", tool: "b", args: ["x".repeat(101)] } },
    { ...good, canAllow: false, mcp: [] },
    { ...good, call: "bad id!" },
    { ...good, call: "" },
    { ...good, url: "https://x.dev/" },
    { ...good, url: "https://" },
    { ...good, url: "ftp://x.dev/" },
    { ...good, url: "https://x.dev/ a" },
    { ...good, url: "HTTPS://x.dev/" },
    { ...good, description: "d".repeat(500) },
    { ...good, description: "d".repeat(501) },
    { ...good, description: " " },
    { ...good, tool: "" },
    { ...good, cwd: "/w\n" },
    { ...good, command: null },
    (({ expiresAt, ...rest }) => rest)(good),
    null,
    [good],
    "x",
  ];
  out.wellFormedPermission = shapes.map((s) => [s === undefined ? null : JSON.parse(JSON.stringify(s)), wellFormedPermission(s)]);
  const replies: unknown[] = [
    { ask: "x", by: "win", of: "s", allow: true },
    { ask: "x", by: "win", of: "s", allow: "yes" },
    { ask: "", by: "win", of: "s", allow: true },
    { ask: "x".repeat(101), by: "win", of: "s", allow: true },
    { ask: "x", by: "win", of: "s".repeat(200), allow: false },
    { ask: "x", by: "win", of: "s", allow: true, more: 1 },
    { ask: "x", by: "win", allow: true },
    [],
    null,
  ];
  out.wellFormedPermReply = replies.map((r) => [r, wellFormedPermReply(r)]);
  out.wellFormedSettled = ["terminal", "timeout", "ended", "Ended", "", 1, null].map((x) => [x, wellFormedSettled(x)]);
  out.permissionChoices = [["A: Allow once", "B: Deny"], ["A: Allow once"], ["B: Deny", "A: Allow once"], ["A: Allow once", "B: Deny", "C"], "A: Allow once", null, [1, 2]].map((x) => [x, permissionChoices(x)]);
}

// ---- people and permission answers ----
{
  const member = (name: string, extra: Record<string, unknown>) => ({ name, pk: `pk-${name}`, scopes: [], owner: false, joined: 0, active: true, lastSeen: 0, messages: 0, ...extra });
  const members = new Map(
    [
      member("jow", { kind: "human", owner: true }),
      member("jow-2", { kind: "human", sponsor: { user: "u1", name: "Jow", handle: "jow" } }),
      member("bot", { kind: "agent", sponsor: { user: "u1", name: "Jow" } }),
      member("eve", { kind: "human", sponsor: { user: "u2", name: "Eve" } }),
      member("old", { kind: "human", active: false, sponsor: { user: "u1", name: "Jow" } }),
      member("pal", { kind: "agent", sponsor: { user: "u2", name: "Eve" } }),
      member("orphan", { kind: "agent" }),
      member("nobody-human", { kind: "agent", sponsor: { user: "u9", name: "Nine" } }),
    ].map((m) => [m.name, m]),
  );
  const names = [...members.keys(), "ghost"];
  out.answersAsHuman = [json(members), names.flatMap((a) => names.map((n) => [a, n, answersAsHuman({ members } as never, a, n)]))];

  const T = 1_800_000_000_000;
  const permission = { tool: "Bash", command: "ls", cwd: "/w", nonce: "n0nce_ABCDEF12", expiresAt: T + 60_000, canAllow: true };
  const asks: Record<string, unknown>[] = [
    { v: 1, id: "ask1", from: "bot", kind: "blocking", body: "Allow?", ts: T, seq: 10, to: ["jow", "jow-2"], esc: true, permission, sig: "SIG", sigOk: true },
    { v: 1, id: "ask2", from: "bot", kind: "blocking", body: "Allow?", ts: T, seq: 11, to: ["jow", "eve"], esc: true, permission: { ...permission, canAllow: false }, sig: "SIG2", sigOk: true },
    { v: 1, id: "ask3", from: "bot", kind: "blocking", body: "Allow?", ts: T, seq: 12, to: ["jow"], permission, sig: "SIG3", sigOk: true },
    { v: 1, id: "ask4", from: "pal", kind: "blocking", body: "Allow?", ts: T, seq: 13, to: ["eve", "jow"], esc: true, permission, sig: "SIG4", sigOk: true },
    { v: 1, id: "ask5", from: "bot", kind: "blocking", body: "Allow?", ts: T, seq: 14, to: ["jow"], esc: true, permission, sigOk: true },
  ];
  const cases: unknown[] = [];
  let seq = 100;
  for (const ask of asks)
    for (const from of ["jow", "jow-2", "eve", "bot", "old", "pal"])
      for (const allow of [true, false])
        for (const twist of ["", "late", "unverified", "notre", "event", "wrongsig", "copy", "early", "rts"]) {
          seq++;
          const s = twist === "early" ? (ask.seq as number) - 1 : seq;
          const reply: Record<string, unknown> = {
            v: 1,
            id: `r${seq}`,
            from,
            kind: twist === "event" ? "event" : "msg",
            body: allow ? "A" : "B",
            ts: twist === "late" ? T + 120_000 : T + 1000,
            ...(twist === "rts" ? { rts: T + 61_000 } : {}),
            seq: s,
            re: twist === "notre" ? [1] : [ask.seq],
            perm: { ask: ask.id, by: ask.from, of: twist === "wrongsig" ? "OTHER" : (ask.sig ?? "SIG"), allow },
            sigOk: true,
          };
          const trust = new Map<number, string>([
            [ask.seq as number, ask.id === "ask4" && from === "eve" && !allow ? "refused" : "verified"],
            [s, twist === "unverified" ? "forged" : "verified"],
          ]);
          const bySeq = new Map([[s, reply]]);
          const given = twist === "copy" ? { ...reply } : reply;
          const state = { members, trust, bySeq };
          cases.push([asks.indexOf(ask), from, allow, twist, seq, permissionAnswer(ask as never, given as never, state as never), permissionReply(ask as never, allow, state as never)]);
        }
  out.permissionAnswer = { asks, cases };
}

// ---- next expiry ----
{
  const T0 = 1_700_000_000_000;
  const cases: unknown[] = [];
  for (let c = 0; c < 40; c++) {
    const openAsks = Array.from({ length: int(3) }, (_, i) => ({ v: 1, id: `a${i}`, from: "bot", kind: "blocking", body: "?", ts: T0, seq: i + 1, sigOk: true, ...(rand() < 0.6 ? { permission: { tool: "Bash", command: "ls", cwd: "/w", nonce: "n0nce_ABCDEF12", expiresAt: T0 + int(10) * 60_000, canAllow: true } } : {}) }));
    const facts = new Map(Array.from({ length: int(3) }, (_, i) => [`f${i}`, { key: `f${i}`, value: "v", by: "ann", ts: T0, seq: i, ...(rand() < 0.6 ? { expires: T0 + int(10) * 60_000 } : {}) }]));
    const leases = new Map(
      Array.from({ length: int(3) }, (_, i) => [
        `l${i}`,
        {
          name: `l${i}`,
          ...(rand() < 0.7 ? { holder: pick(["ann", ""]) } : {}),
          since: T0,
          until: T0 + int(10) * 60_000,
          queue: Array.from({ length: int(3) }, () => ({ name: "bob", ttl: 60_000, joined: T0 - int(3) * 3_600_000 + int(10) * 60_000 })),
        },
      ]),
    );
    const now = T0 + int(6) * 60_000;
    cases.push([openAsks, json(facts), json(leases), now, nextExpiry({ openAsks, facts, leases } as never, now)]);
  }
  out.nextExpiry = cases;
}

// ---- times ----
{
  out.inOrder = Array.from({ length: 20 }, () => {
    const items = Array.from({ length: int(8) }, (_, i) => [i, rand() < 0.7 ? int(5) : null] as const);
    return [items, inOrderOfHappening(items, (x) => x[1] ?? undefined).map((x) => x[0])];
  });
  out.heldBefore = [
    [1, 1],
    [2, 1],
    [null, 1],
    [1, null],
    [null, null],
    [0, 0],
  ].map(([e, s]) => [e, s, heldBefore(e ?? undefined, s ?? undefined)]);
}

// ---- stages, PRs and review checks over random channels ----
{
  const cases: unknown[] = [];
  const HEADS = ["a".repeat(40), "b".repeat(40), "a".repeat(7), "c".repeat(40), "abc"];
  for (let c = 0; c < 22; c++) {
    const prefix = pick(["T", "T", "T", null, "kw-"]);
    const repos = pick([["o/r"], ["O/R", "x/y"], []]);
    const github = fresh();
    for (let i = 0, n = int(6); i < n; i++) {
      const repo = pick(["o/r", "O/R", "x/y"]);
      const number = 1 + int(5);
      const state = pick(["open", "open", "closed", "merged"] as const);
      const sha = maybe(pick(HEADS), 0.8);
      github.prs.set(prKey(repo, number), {
        repo,
        number,
        state,
        at: int(100),
        seq: pick([0, 3, 6, 7, 9]),
        ...(rand() < 0.8 ? { branch: pick(["T1-x", "T2", "t3/a", "kw-4", "main", "bus/T5-y"]) } : {}),
        ...(sha ? { sha } : {}),
        ...(rand() < 0.3 ? { url: "https://github.com/o/r/pull/1" } : {}),
        ...(rand() < 0.3 ? { title: "a title" } : {}),
        ...(state === "merged" && rand() < 0.5 ? { mergedAt: int(5000) } : {}),
        ...(state === "merged" && rand() < 0.5 ? { merge: pick(HEADS) } : {}),
      });
    }
    for (const sha of HEADS)
      if (rand() < 0.5) {
        const runs = new Map();
        for (const name of ["ci", "lint", "kiwi/review", "kiwi/review/room"])
          if (rand() < 0.5) runs.set(name, { name, at: 1, ...(rand() < 0.7 ? { conclusion: pick(["success", "failure", "cancelled", "neutral", ""]) } : {}), ...(rand() < 0.5 ? { run: 1 + int(4) } : {}) });
        github.checks.set(shaKey(pick(["o/r", "O/R"]), sha), runs);
      }
    if (rand() < 0.5) github.rules.set("o/r", { repo: "o/r", branch: "main", required: pick([[], ["ci"], ["ci", "lint"], ["kiwi/review"]]), merge: pick([[], ["squash"], ["merge", "rebase"]]), seq: 1 });
    const tasks = new Map();
    for (let id = 1; id <= 5; id++) {
      const rounds = Array.from({ length: int(3) }, (_, n) => {
        const kind = pick(["open", "approved", "rejected", "withdrawn"]);
        const result = kind === "open" ? { kind } : kind === "withdrawn" ? { kind, seq: 1 } : { kind, by: "rev", seq: 1, ts: 1 };
        return {
          n: n + 1,
          by: "ann",
          seq: n,
          ts: n,
          result,
          ...(rand() < 0.7 ? { at: pick(HEADS) } : {}),
          ...(rand() < 0.3 ? { kept: [{ head: pick(HEADS), approved: pick(HEADS), how: "same-tree", repo: "o/r", ref: "main", tip: "t", seq: 1, by: "x" }] } : {}),
        };
      });
      const state = pick(["todo", "doing", "review", "landing", "done"]);
      tasks.set(
        id,
        baseTask(id, state, {
          createdAt: int(3000),
          rounds,
          ...(rand() < 0.5 ? { owner: pick(["ann", ""]) } : {}),
          ...(rand() < 0.3 ? { review: pick(["*", "bob", ""]) } : {}),
          ...(state === "done" && rand() < 0.3 ? { cancelled: true } : {}),
          ...(rand() < 0.4 ? { lander: pick(["lan", ""]) } : {}),
          ...(rand() < 0.4
            ? {
                proof: [
                  { seq: 1, by: "ann", ts: 1, url: pick(["https://github.com/o/r/pull/2", "https://github.com/O/R/pull/3 and https://github.com/x/y/pull/1", "https://ci.example/run/1", "not a link"]), ...(rand() < 0.5 ? { label: "ci run" } : {}) },
                ],
              }
            : {}),
          ...(state === "landing" && rand() < 0.7
            ? {
                steps: [
                  { id: "s1", words: pick(["merge it", ""]), ...(rand() < 0.5 ? { by: pick(["mover", ""]) } : {}), progress: rand() < 0.4 ? { kind: "ended", end: { how: "said", by: "x", seq: 1, ts: 1 } } : { kind: "open" } },
                  { id: "s2", words: "tag it", progress: { kind: "open" } },
                ],
              }
            : {}),
        }),
      );
    }
    const placeOf = new Map<number, unknown>([
      [50, { kind: "task", task: 1 }],
      [51, { kind: "task", task: 2 }],
      [52, { kind: "main" }],
      [53, { kind: "task", task: 1 }],
    ]);
    const trust = new Map<number, string>([
      [50, "verified"],
      [51, "verified"],
      [52, "verified"],
      [53, "forged"],
    ]);
    const messages = [50, 51, 52, 53].map((seq) => ({
      v: 1,
      id: `m${seq}`,
      from: "ann",
      kind: "msg",
      body: "see",
      ts: 1,
      seq,
      sigOk: true,
      imgs: [{ name: "shot\n.png", mime: "image/png", ref: { id: `hash${seq}abcdef`, key: "k", size: 1 } }, { name: "inline.png", mime: "image/png", data: "AA" }],
    }));
    const state = { github, tasks, branchPrefix: prefix, repos, placeOf, trust } as never as Parameters<typeof stageOf>[0];
    const perTask: unknown[] = [];
    for (const t of tasks.values()) {
      const s = stageOf(state, t);
      const refs = evidenceOf(state, t, messages as never);
      const tp = taskPr(state, t.id);
      perTask.push([t.id, json(s), stageText(state, s), refs, refs.map((r) => refText(state, r)), landingWaits(t) ?? null, tp ? [prKey(tp.pr.repo, tp.pr.number), json(tp.checks ?? null)] : null, ((p) => (p ? prKey(p.repo, p.number) : null))(prOfTask(github, prefix, t))]);
    }
    const perPr: unknown[] = [];
    for (const pr of github.prs.values()) perPr.push([json(pr), prLines(state, pr), json(checksOf(state, pr) ?? null)]);
    const review: unknown[] = [];
    for (const check of ["ci", "kiwi/review", "lint", "none"]) review.push([check, retiredHeads(state as never, check), reviewStillRequired(state, check)]);
    for (const repo of ["o/r", "O/R", "x/y"]) for (const sha of HEADS) review.push([repo, sha, recordedRuns(github, repo, sha)]);
    cases.push([{ github: json(github), tasks: json(tasks), branchPrefix: prefix, repos, placeOf: json(placeOf), trust: json(trust) }, messages, perTask, perPr, review]);
  }
  // Hand-built channels for the stages random ones rarely reach.
  for (const required of [undefined, ["ci", "lint"], ["ci"]]) {
    const github = fresh();
    const A = "a".repeat(40);
    const B = "b".repeat(40);
    const C = "c".repeat(40);
    const D = "d".repeat(40);
    const pr = (number: number, sha: string, state: "open" | "merged" = "open") => github.prs.set(prKey("o/r", number), { repo: "o/r", number, state, branch: `T${number}-x`, sha, at: number, seq: 10 });
    pr(1, A);
    pr(2, B);
    pr(3, C);
    pr(4, D);
    pr(5, A, "merged");
    github.checks.set(shaKey("o/r", A), new Map([["ci", { name: "ci", at: 1, conclusion: "failure" }], ["lint", { name: "lint", at: 1, conclusion: "success" }]]));
    github.checks.set(shaKey("o/r", B), new Map([["ci", { name: "ci", at: 1, status: "in_progress" }], ["lint", { name: "lint", at: 1 }]]));
    github.checks.set(shaKey("o/r", C), new Map([["ci", { name: "ci", at: 1, conclusion: "success" }]]));
    if (required) github.rules.set("o/r", { repo: "o/r", branch: "main", required, merge: ["squash"], seq: 1 });
    const verdict = (kind: string, at: string) => ({ n: 1, by: "ann", seq: 1, ts: 1, at, result: { kind, by: "rev", seq: 2, ts: 2 } });
    const tasks = new Map<number, unknown>([
      [1, baseTask(1, "doing", { owner: "ann" })],
      [2, baseTask(2, "doing", { owner: "ann" })],
      [3, baseTask(3, "review", { owner: "ann", rounds: [verdict("rejected", C)] })],
      [4, baseTask(4, "landing", { owner: "ann", review: "*", rounds: [verdict("approved", A)] })],
      [5, baseTask(5, "done", { owner: "ann" })],
      [6, baseTask(6, "done", { owner: "ann", rounds: [verdict("approved", B)], proof: [{ seq: 1, by: "ann", ts: 1, url: "https://github.com/o/r/pull/2" }] })],
    ]);
    const state = { github, tasks, branchPrefix: "T", repos: ["o/r"], placeOf: new Map(), trust: new Map() } as never as Parameters<typeof stageOf>[0];
    const perTask: unknown[] = [];
    for (const t of (tasks as Map<number, never>).values()) {
      const st = stageOf(state, t);
      const refs = evidenceOf(state, t, []);
      const tp = taskPr(state, (t as { id: number }).id);
      perTask.push([(t as { id: number }).id, json(st), stageText(state, st), refs, refs.map((r) => refText(state, r)), landingWaits(t) ?? null, tp ? [prKey(tp.pr.repo, tp.pr.number), json(tp.checks ?? null)] : null, ((p) => (p ? prKey(p.repo, p.number) : null))(prOfTask(github, "T", t))]);
    }
    const perPr = [...github.prs.values()].map((p) => [json(p), prLines(state, p), json(checksOf(state, p) ?? null)]);
    const review = ["ci", "kiwi/review"].map((check) => [check, retiredHeads(state as never, check), reviewStillRequired(state, check)]);
    cases.push([{ github: json(github), tasks: json(tasks), branchPrefix: "T", repos: ["o/r"], placeOf: [], trust: [] }, [], perTask, perPr, review]);
  }
  out.stages = cases;
}

const file = join(import.meta.dir, "state_b.json");
writeFileSync(file, `${JSON.stringify(out)}\n`);
console.log(`wrote ${file}`);
