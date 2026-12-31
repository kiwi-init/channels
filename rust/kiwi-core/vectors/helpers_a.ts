// Writes helpers_a.json: what the TypeScript text and shape rules answer for
// tricky inputs (unicode, control and direction characters, long strings,
// emoji, every kind of whitespace). tests/helpers_a_vectors.rs reads it and
// must answer the same for every case.
// Run from the repo root: bun rust/kiwi-core/vectors/helpers_a.ts
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { isTaskPlace } from "../../../packages/core/src/task-place.ts";
import { sameFacts, wellFormedSnapshot } from "../../../packages/core/src/task-snapshot.ts";
import { choiceIn, parseArtifact, wellFormedArtifact, wellFormedCheck } from "../../../packages/core/src/checks.ts";
import { readRuns } from "../../../packages/core/src/membership.ts";
import { inlineText, runsLine } from "../../../packages/core/src/names.ts";
import { isMemoryKey, isSettingKey, isTopic, memoryIndex, memoryOf, nearTopics, summaryOf, topicOf } from "../../../packages/core/src/memory.ts";
import { cleanNeeds, fits } from "../../../packages/core/src/needs.ts";
import { carriedPersona, cleanPersona, personaAnswers, personaLines, personaScopes, asksPeople, type Persona } from "../../../packages/core/src/personality.ts";
import { PRESETS } from "../../../packages/core/src/presets.ts";
import { describeScopes, parseScopes, presetOf, readScopes, refusal, wireScopes, SCOPES, type Scope } from "../../../packages/core/src/scopes.ts";
import { parseSpan, spanText, waitFromOlder, wellFormedStepEdit, wellFormedStepLanded, wellFormedStepSpec, wellFormedStepSpecs } from "../../../packages/core/src/steps.ts";

// A small seeded generator, so the vectors are the same on every run.
let seed = 0x2f6b_1d3a;
const rand = () => {
  seed ^= seed << 13;
  seed ^= seed >>> 17;
  seed ^= seed << 5;
  return (seed >>> 0) / 0x1_0000_0000;
};
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;

// Strings JavaScript can hold but JSON (and Rust) can't: never inputs. Outputs that cut a
// surrogate pair in half lose the lone half, as js::slice_to does.
const wellFormed = (s: string) => !/\p{Cs}/u.test(s);
const fix = (s: string) => s.replace(/\p{Cs}/gu, "");
const fixAll = (x: unknown): unknown => (typeof x === "string" ? fix(x) : Array.isArray(x) ? x.map(fixAll) : x && typeof x === "object" ? Object.fromEntries(Object.entries(x).map(([k, v]) => [k, fixAll(v)])) : x);

const codepoints = [
  ...Array.from({ length: 32 }, (_, i) => i),
  ...Array.from({ length: 33 }, (_, i) => 0x7f + i),
  ...Array.from({ length: 5 }, (_, i) => 0x200b + i),
  ...Array.from({ length: 7 }, (_, i) => 0x2028 + i),
  ...Array.from({ length: 10 }, (_, i) => 0x2060 + i),
  0xfeff, 0x00a0, 0x1680, 0x2000, 0x2007, 0x200a, 0x202f, 0x205f, 0x3000, 0x0085, 0x180e, 0x00ad,
];
const ALPHABET = [
  ..."abcXYZ019-_.,:;#@/+()!? ",
  "\t", "\n", "\r", "\r\n", "  ", " ", "　", " ", " ", "﻿", "​", "‮", "⁦", "\u0000", "\u0007", "\u001b", "\u007f", "\u0085", "\u009f",
  "é", "é", "ß", "İ", "Σ", "ΑΣ", "ﬁ", "K", "Ⅷ", "漢字", "🥝", "👩‍💻", "🇧🇷", "𝔘", "#", "##", "# ", "\u{1F600}",
];
const generated = (n: number, most: number) =>
  Array.from({ length: n }, () => {
    const len = Math.floor(rand() * most);
    let s = "";
    for (let i = 0; i < len; i++) s += pick(ALPHABET);
    return s;
  });

const BASE: string[] = [
  "",
  " ",
  "\t\n\r",
  "one  two",
  " one\t\n\u0000two ",
  "é́ 🥝 漢字",
  "a  b‮c",
  "Release Flow!",
  "  --x--  ",
  "# Heading\nbody",
  "\n\n## \t Title  \nmore",
  "#\n#\n# x",
  "memory.release-flow",
  "memory.Bad Topic",
  "role.reviewer",
  "lead checkpoint/x",
  "answering #3",
  "flow",
  "flow.x",
  "next",
  "nextjs",
  "schedule-ran.daily",
  "ΑΣ ΣΑΣ",
  "İstanbul",
  "Kelvin K",
  "ﬁle",
  "xcode, gpu  XCODE ,,windows",
  ...[39, 40, 41, 47, 48, 49, 59, 60, 61, 99, 100, 101, 119, 120, 121].flatMap((n) => ["x".repeat(n), "🥝".repeat(Math.ceil(n / 2)), "x".repeat(n - 1) + "🥝"]),
  ...[199, 200, 201, 299, 300, 301, 499, 500, 501].flatMap((n) => ["x".repeat(n), "x".repeat(n - 1) + "🥝"]),
  " a ".repeat(70),
  ...codepoints.flatMap((code) => {
    const c = String.fromCodePoint(code);
    return [c, `a${c}b`, ` a${c}${c}  b `];
  }),
  codepoints.map((code) => String.fromCodePoint(code)).join(""),
];
const TEXTS = [...BASE, ...generated(120, 40), ...generated(5, 300)].filter(wellFormed);
const SHORT = TEXTS.filter((t) => t.length <= 60);

const out: Record<string, unknown[]> = {};

// ---- membership ----
out.inline = [];
const MAXES = [-1, 0, 2, 40, 120, 500];
for (const s of TEXTS) out.inline.push([s, MAXES.map((max) => fix(inlineText(s, max)))]);
out.runs = [];
for (const h of [...BASE.slice(0, 30), ...generated(40, 80)].filter(wellFormed)) {
  const m = pick(TEXTS);
  const runs = readRuns({ harness: h, model: m });
  out.runs.push([{ harness: h, model: m }, fixAll(runs ?? null), runs ? fix(runsLine(runs)) : ""]);
}
for (const x of [null, "codex", 3, [], { harness: "codex" }, { harness: 1, model: "m" }, { harness: "h", model: null }]) out.runs.push([x, readRuns(x) ?? null, ""]);

// ---- memory ----
out.topics = TEXTS.map((s) => [s, topicOf(s), isTopic(s), isSettingKey(s), isMemoryKey(s), fix(summaryOf(s))]);
const SLUGS = ["release-flow", "release-notes-flow", "prefs", "deploy", "a", "a-1", "a-2", "a-3", "a-4", "flow", "release", "x-y-z", "y", "notes", "0-day", "a--b", ""];
out.near = [];
for (let i = 0; i < 200; i++) {
  const topics = Array.from({ length: Math.floor(rand() * 8) }, () => pick(SLUGS));
  const topic = pick(SLUGS);
  const most = pick([0, 1, 3, 5]);
  out.near.push([topic, topics, most, nearTopics(topic, topics, most)]);
}
const KEYS = ["memory.release-flow", "memory.prefs", "memory.Bad Topic", "staging", "role.reviewer", "Prefs", "release.date", "memory.release-date", "Release Date", "flow", "next", "memory.", "!!!", "x".repeat(60), "memory." + "y".repeat(48), "memory." + "y".repeat(49), "ΑΣ", "a b"];
out.memory = [];
for (let i = 0; i < 50; i++) {
  const facts = new Map<string, { value: string; by?: string; ts?: number }>();
  for (let j = Math.floor(rand() * 7); j > 0; j--) {
    const f: { value: string; by?: string; ts?: number } = { value: pick(SHORT) };
    if (rand() < 0.8) f.by = pick(["atlas", "maya", "a\nb", "🥝".repeat(30)]);
    if (rand() < 0.8) f.ts = pick([0, 1, 5, 5, 20, 1_700_000_000_000]);
    facts.set(pick(KEYS), f);
  }
  const notes = memoryOf(facts);
  out.memory.push([[...facts], fixAll(notes), fixAll(memoryIndex(notes, pick(["kiwi", "kw"])))]);
}

// ---- needs ----
out.needs = [];
for (const s of SHORT.filter((_, i) => i % 3 === 0)) out.needs.push(["text", s, cleanNeeds(s)]);
for (let i = 0; i < 150; i++) {
  const list = Array.from({ length: Math.floor(rand() * 5) }, () => pick([...TEXTS.slice(0, 60), "Xcode", "gpu", "GPU ", "macos", "arm64"]));
  out.needs.push(["list", list, cleanNeeds(list)]);
}
out.fits = [];
const CARDS = [undefined, {}, { os: "macos", arch: "arm64", tools: ["xcode", "docker"] }, { os: " Linux ", tools: ["GPU", " ", "ΑΣ"] }, { tools: ["İ", "ß"] }, { arch: "x64" }];
for (let i = 0; i < 150; i++) {
  const card = pick(CARDS);
  const needs = Array.from({ length: Math.floor(rand() * 4) }, () => pick(["xcode", "macos", "ARM64", "gpu", "linux", "x64", "i̇", "ß", "σς", "ας", " docker ", "windows", ""]));
  out.fits.push([card ?? null, needs, fits(card, needs)]);
}

// ---- personality ----
const personas: Persona[] = PRESETS.map((p) => ({ name: p.name, role: p.role, capabilities: p.capabilities, areas: p.areas, instructions: p.instructions }));
const builder = personas[0]!;
const small = { name: "B", role: "builder", capabilities: ["write"], areas: [], instructions: "i" };
out.persona = [];
const bad: unknown[] = [null, "builder", [], 3, {}, { ...builder, askPeople: null }, { ...builder, askPeople: "yes" }, { ...builder, role: "boss" }, { ...builder, capabilities: ["write", "root"] }, { ...builder, capabilities: "write" }, { ...builder, areas: "web" }, { ...builder, areas: Array.from({ length: 21 }, (_, i) => `a${i}/`) }, { ...builder, instructions: null }, { ...builder, name: 3 }];
for (const x of bad) out.persona.push([x, cleanPersona(x)]);
for (const p of personas) out.persona.push([p, cleanPersona(p)]);
// One field of a small persona changed: [field, text, what cleanPersona answers].
out.personaField = [];
for (const s of [...SHORT.filter((_, i) => i % 4 === 0), "x".repeat(99) + " ", "x".repeat(100), "x".repeat(101), " ".repeat(100) + "x"]) {
  for (const field of ["name", "instructions", "areas"] as const) {
    const x = field === "areas" ? { ...small, areas: [s, " web/ ", s] } : { ...small, [field]: s };
    out.personaField.push([field, s, fixAll(cleanPersona(x))]);
  }
}
for (const s of ["x".repeat(2000), "x".repeat(2001), "🥝".repeat(1000), "🥝".repeat(1001), "x".repeat(1999) + "\u0000"]) out.personaField.push(["instructions", s, cleanPersona({ ...small, instructions: s })]);
for (let i = 0; i < 60; i++) {
  const caps = Array.from({ length: Math.floor(rand() * 6) }, () => pick(["write", "tasks", "prs", "merge", "review", "release", "assign", "notes"]));
  const x = { ...small, role: pick(["builder", "lead", "boss"]), capabilities: caps, ...(rand() < 0.5 ? { askPeople: rand() < 0.5 } : {}) };
  out.persona.push([x, cleanPersona(x)]);
}
out.personaLines = [];
for (let i = 0; i < 80; i++) {
  const base = pick(personas);
  const p: Persona = {
    ...base,
    name: rand() < 0.5 ? base.name : pick(TEXTS),
    capabilities: rand() < 0.5 ? base.capabilities : (["write", "review", "assign"] as Persona["capabilities"]).filter(() => rand() < 0.6),
    areas: rand() < 0.5 ? [] : [pick(TEXTS), pick(TEXTS)],
    instructions: rand() < 0.1 ? base.instructions : pick(TEXTS),
    ...(rand() < 0.3 ? { askPeople: rand() < 0.5 } : {}),
  };
  const now = rand() < 0.5;
  const asked = pick([" Builder ", "lead", p.name, p.name.toUpperCase(), "", "bug-hunter"]);
  out.personaLines.push([p, now, fixAll(personaLines(p, now)), asksPeople(p), personaScopes(p), asked, personaAnswers(p, asked)]);
}
out.carried = [];
for (let i = 0; i < 120; i++) {
  const lead = rand() < 0.3;
  const role = rand() < 0.2 ? undefined : pick(SHORT);
  const about = rand() < 0.2 ? undefined : pick(SHORT);
  const scopes = SCOPES.filter(() => rand() < 0.5) as Scope[];
  out.carried.push([lead, role ?? null, about ?? null, scopes, fixAll(carriedPersona(lead, role, about, scopes) ?? null)]);
}

// ---- scopes ----
out.readScopes = [];
for (const x of [null, "post", [], ["post", "admin", "facts"], ["facts", "post", "post"], Array(32).fill("post"), Array(33).fill("post"), ["x".repeat(32), "ask"], ["x".repeat(33), "ask"], ["🥝".repeat(16)], ["🥝".repeat(17)], ["post", 3], ["tasks", "claims", "ask"]]) out.readScopes.push([x, readScopes(x)]);
out.parseScopes = TEXTS.slice(0, 120)
  .concat(["member", " FULL ", "read-only", "readonly\n", "READ-ONLY", "contributor", "post, claims"])
  .map((s) => [s, parseScopes(s)]);
out.scopeSets = [];
for (let mask = 0; mask < 16; mask++) {
  const s = SCOPES.filter((_, i) => mask & (1 << i)) as Scope[];
  const shuffled = [...s].reverse();
  out.scopeSets.push([shuffled, presetOf(shuffled), describeScopes(shuffled), wireScopes(shuffled)]);
}
out.refusal = [];
const OPS = [undefined, "ask.close", "task.add", "task.claim", "task.update", "task.first", "task.nudge", "task.wake", "task.snapshot", "task.wait", "task.wait.end", "ask.name", "spec.set", "spec.ready", "spec.unready", "claim", "release", "fact.set", "fact.del", "hello", "color.set", "scope.set", "Task.add"];
// [kind, op, what refusal answers for each of REFUSAL_SCOPES].
const REFUSAL_SCOPES = [[], ["post"], ["ask"], ["tasks"], ["facts"], ["post", "ask", "tasks", "facts"]] as Scope[][];
for (const kind of ["msg", "ask", "blocking", "ack", "status", "done", "event"] as const)
  for (const op of OPS) out.refusal.push([kind, op ?? null, REFUSAL_SCOPES.map((scopes) => refusal(scopes, { kind, ev: op === undefined ? undefined : ({ op } as never) }))]);

// ---- checks ----
const SHA = "1be7a28f3c4d5e6f708192a3b4c5d6e7f8091a2b";
const SPECS = [
  `pr:kiwi-init/channels#1796@${SHA}`,
  `  pr:o/r#0001@${SHA}  `,
  `pr:o/r#0@${SHA}`,
  `pr:o/r#9007199254740991@${SHA}`,
  `pr:o/r#9007199254740992@${SHA}`,
  `pr:o/r#99999999999999999999@${SHA}`,
  `pr:o/r/x#1@${SHA}`,
  `pr:o r#1@${SHA}`,
  `pr:o/r#1@${SHA.toUpperCase()}`,
  `pr:o/r#1@${SHA}0`,
  `pr:o/r##1@${SHA}`,
  `pr:${"a".repeat(100)}/${"b".repeat(100)}#1@${SHA}`,
  `pr:${"a".repeat(101)}/b#1@${SHA}`,
  `pr:o/🥝#1@${SHA}`,
  "pr:kiwi-init/channels#1796@1be7a28",
  "run:deploy-api-42",
  "run:",
  "run:a b",
  `run:${"x".repeat(200)}`,
  `run:${"x".repeat(201)}`,
  "run:gh/123:attempt@2+x",
  "npm:@scope/lib@1.2.3",
  "npm:lib@1.2.3-rc.1+build.5",
  "npm:lib@1.2",
  "npm:Lib@1.2.3",
  "npm:@scope@1.2.3",
  "npm:@1.2.3",
  "npm:lib",
  "npm:lib@",
  "npm:lib@1.2.3-",
  `npm:${"a".repeat(215)}@1.0.0`,
  "tag:v1.2.3",
  ":run:x",
  "run",
  "",
  "RUN:x",
];
out.artifacts = [...SPECS, ...SHORT.slice(0, 40), ...SHORT.slice(0, 60).map((s) => `run:${s}`), ...SHORT.slice(0, 30).map((s) => `npm:${s}@1.0.0`)].map((s) => [s, fixAll(parseArtifact(s))]);
out.wellFormedArtifact = [
  { kind: "pr", repo: "o/r", pr: 1, sha: SHA },
  { kind: "pr", repo: "o/r", pr: 1.5, sha: SHA },
  { kind: "pr", repo: "o/r", pr: 1e20, sha: SHA },
  { kind: "pr", repo: "o/r", pr: "1", sha: SHA },
  { kind: "pr", repo: "o/r", pr: 1, sha: SHA, extra: 1 },
  { kind: "run", id: "x" },
  { kind: "run", id: 3 },
  { kind: "npm", pkg: "a", version: "1.0.0" },
  { kind: "npm", pkg: "a", version: "1.0.0", x: 1 },
  { kind: "tag", name: "v1" },
  null,
  [],
].map((a) => [a, wellFormedArtifact(a)]);
const kde = { phase: "pre-ship", decider: "kde", artifact: { kind: "run", id: "x" } };
out.wellFormedCheck = [
  kde,
  { ...kde, phase: "post" },
  { ...kde, phase: "later" },
  { ...kde, replaces: 3 },
  { ...kde, replaces: 0 },
  { ...kde, replaces: null },
  { ...kde, replaces: 2.5 },
  { ...kde, extra: 1 },
  { ...kde, decider: "x".repeat(50) },
  { ...kde, decider: "x".repeat(51) },
  { ...kde, decider: "a b" },
  { ...kde, decider: "é" },
  { phase: "post", decider: "k" },
].map((c) => [c, wellFormedCheck(c)]);
const CHOICES = [["A: ship it", "B) wait", "no"], ["Yes", "No"], ["", "  ", "A"], ["A - one", "A. two"], ["a: lower", "Z-last"], []];
out.choices = [];
for (const choices of CHOICES) for (const body of ["A", " A ", "A: ship it", "B - why not", "Bad", "C", "no", " no ", "", "  ", "Yes", "Z", "Z:", "a", "A　.", "A "]) out.choices.push([body, choices, choiceIn(body, choices) ?? null]);

// ---- steps ----
const NUMS = [0, -1, 1, 1.5, 60_000, 31_622_400_000, 31_622_400_001, 1e20, 9007199254740991, 9007199254740992, "5", null];
const STEP_TEXT = [...SHORT.slice(0, 100), "x".repeat(200), "x".repeat(201), "y".repeat(64), "y".repeat(65), "z".repeat(300), "z".repeat(301), "a\rb", "🥝".repeat(100), "🥝".repeat(101)];
out.stepSpec = [];
const SPEC_BASE = [
  { words: "merge", detector: { kind: "pr-merged" } },
  { words: "answered", detector: { kind: "answered", ask: 3 } },
  { words: "soak", wait: { reason: "soak in hml", ms: 600_000 } },
  { words: "deploy", by: "jow", run: { id: "d-1", expected: 60_000 } },
  { words: "deploy", run: { expected: 60_000 } },
  { words: "x", extra: 1 },
  { words: "x", detector: { kind: "pr-merged", x: 1 } },
  { words: "x", detector: { kind: "answered", ask: 0 } },
  { words: "x", detector: { kind: "other" } },
  { words: "x", wait: { reason: "r" } },
  { words: "x", wait: { reason: "r", ms: 5, until: 6 } },
  { words: "x", by: "a", run: { id: "a b", expected: 5 } },
  { words: "x", by: null },
  null,
  [],
  "merge",
];
for (const s of SPEC_BASE) out.stepSpec.push([s, wellFormedStepSpec(s)]);
for (const t of STEP_TEXT) {
  out.stepSpec.push([{ words: t }, wellFormedStepSpec({ words: t })]);
  out.stepSpec.push([{ words: "x", by: t }, wellFormedStepSpec({ words: "x", by: t })]);
  out.stepSpec.push([{ words: "x", wait: { reason: t, ms: 5 } }, wellFormedStepSpec({ words: "x", wait: { reason: t, ms: 5 } })]);
}
for (const n of NUMS) {
  out.stepSpec.push([{ words: "x", wait: { reason: "r", ms: n } }, wellFormedStepSpec({ words: "x", wait: { reason: "r", ms: n } })]);
  out.stepSpec.push([{ words: "x", by: "a", run: { expected: n } }, wellFormedStepSpec({ words: "x", by: "a", run: { expected: n } })]);
  out.stepSpec.push([{ words: "x", detector: { kind: "answered", ask: n } }, wellFormedStepSpec({ words: "x", detector: { kind: "answered", ask: n } })]);
}
out.stepSpecs = [[], [{ words: "x" }], Array(20).fill({ words: "x" }), Array(21).fill({ words: "x" }), [{ words: "x" }, { words: "" }], {}, null].map((x) => [x, wellFormedStepSpecs(x)]);
out.stepEdit = [];
const IDS = ["s1", "s0", "s01", "s999999", "s1000000", "S1", "s1 ", "x", 1, null];
const EDITS: unknown[] = [];
for (const id of IDS) {
  EDITS.push({ kind: "remove", id }, { kind: "unhold", id }, { kind: "move", id, before: "s2" }, { kind: "move", id }, { kind: "add", step: { words: "x" }, before: id }, { kind: "by", id, by: null }, { kind: "by", id, by: "jow" }, { kind: "skip", id, why: "done" }, { kind: "hold", id, reason: "wait" }, { kind: "run", id, run: "r-1" });
}
for (const t of STEP_TEXT) EDITS.push({ kind: "skip", id: "s1", why: t }, { kind: "by", id: "s1", by: t }, { kind: "hold", id: "s1", reason: t }, { kind: "run", id: "s1", run: t });
for (const n of NUMS) EDITS.push({ kind: "wait", id: "s1", reason: "r", ms: n }, { kind: "run", id: "s1", run: "r", expected: n });
EDITS.push({ kind: "move", id: "s1", before: "s1" }, { kind: "by", id: "s1" }, { kind: "remove", id: "s1", x: 1 }, { kind: "add", step: { words: "x", by: "a", run: { expected: 5 } } }, { kind: "add" }, { kind: "nope", id: "s1" }, null, "remove");
for (const e of EDITS) out.stepEdit.push([e, wellFormedStepEdit(e)]);
out.stepLanded = [];
const LANDED: Record<string, unknown>[] = [
  { step: "s1" },
  { step: "s0" },
  { step: "s1", link: "https://x.y/z", note: "ok" },
  { step: "s1", link: "http://x.y/z" },
  { step: "s1", link: "https://" },
  { step: "s1", link: "https://x y" },
  { step: "s1", link: "https://x　y" },
  { step: "s1", link: "https://x\u0085y" },
  { step: "s1", link: `https://${"x".repeat(492)}` },
  { step: "s1", link: `https://${"x".repeat(493)}` },
  { step: "s1", link: 3 },
  { step: "s1", artifact: { kind: "run", id: "x" } },
  { step: "s1", artifact: { kind: "run", id: "x" }, note: "n" },
  { step: "s1", artifact: { kind: "tag" } },
];
for (const t of STEP_TEXT) LANDED.push({ step: "s1", note: t }, { step: "s1", link: `https://${t}` });
for (const e of LANDED) out.stepLanded.push([e, wellFormedStepLanded(e)]);
out.spans = [...TEXTS.slice(0, 60), "90m", " 6h ", "2d", "0m", "366d", "367d", "9999m", "12345m", "1m", "01h", "1H", "1 h", "h", "1", "-1m", "1.5h", "１m"].map((s) => [s, parseSpan(s)]);
out.spanText = [1, 59_999, 60_000, 90_000, 150_000, 3_600_000, 5_400_000, 7_199_999, 7_200_000, 9_000_000, 86_399_999, 86_400_000, 129_600_000, 172_800_000, 216_000_000, 216_000_001, 302_400_000, 0, -1, -60_000, -86_400_000, 31_622_400_000].map((ms) => [ms, spanText(ms)]);
out.waitFromOlder = [
  { reason: "r", ms: 5 },
  { reason: "r", ms: 5, until: 9 },
  { reason: "r", ms: "5" },
  { reason: 3, ms: 5 },
  { kind: "timed", reason: "r", ms: 5 },
  { kind: "hold", reason: "r", by: "a", seq: 3 },
  { kind: "hold", reason: "r", by: "a" },
  { kind: "hold", reason: "r", seq: 3 },
  { kind: "other", reason: "r", ms: 5 },
  { kind: null, reason: "r", ms: 5 },
  null,
  "wait",
].map((w) => [w, waitFromOlder(w) ?? null]);

const FOLDERS = ["/", "/w/a", "/W/a", "/w\\a", "//server/share/a", "\\\\server\\share\\a", "D:/a/b", "d:/a/b", "D:\\a\\b", "D:\\a/b", "D:/A/b", "E:/a/b", "D:/", "D:\\", "D:", "D:a", "DD:/a", "1:/a", "é:/a", ":/a", " D:/a", "a/b", "./a", "~/a", ""];
out.folders = FOLDERS.map((path) => {
  const facts = { path, branch: null, head: "a".repeat(40), subject: "s", dirty: [] };
  return [path, isTaskPlace({ computer: "c", path, branch: null, head: facts.head }), wellFormedSnapshot(facts), FOLDERS.filter((other) => sameFacts(facts, { ...facts, path: other }))];
});

const json = JSON.stringify(out);
for (const [k, v] of Object.entries(out)) if (/\\ud[89a-f][0-9a-f]{2}/i.test(JSON.stringify(v))) throw new Error(`${k} holds a lone surrogate`);
writeFileSync(join(import.meta.dir, "helpers_a.json"), `${json}\n`);
console.log(`helpers_a.json: ${Object.entries(out).map(([k, v]) => `${k} ${v.length}`).join(", ")}; ${(json.length / 1024).toFixed(0)} KB`);
