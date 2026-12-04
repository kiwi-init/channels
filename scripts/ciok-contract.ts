import { spawnSync } from "node:child_process";
import { mkdtempSync, copyFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

type Step = { name?: string; if?: string; run?: string };

const DOC_TESTS: [name: string, command: string][] = [
  ["doc replay, a line you send from the composer shows once, whole, in a second window of yours too", "bun scripts/ui-doc-replay.ts --chromium --second-window --rounds=2"],
  ["doc send, sending at the bottom, scrolled up or a long line keeps the view where it was", "bun scripts/ui-send-scroll.ts"],
  ["doc follow, at the bottom the view follows an agent's lines, also right after you send while it posts and edits, in Chromium and WebKit", "bun scripts/ui-doc-follow.ts"],
  ["rail needs-you, an agent's ask in another channel shows on its tile, stays 1 through a visit, and goes when the ask closes, while you sit in a channel", "bun scripts/ui-rail-needs.ts"],
  [
    "meadow, the scene behind onboarding and the site draws and moves, follows the clock, rests while hidden, holds still for reduced motion and reuses its renderer, in WebKit",
    "bun scripts/ui-meadow.ts",
  ],
  ["doc image order, a line sent with an image from the composer stays above the lines sent after it", "bun scripts/ui-doc-image-order.ts"],
  ["send once, a message whose answer was lost or that was written with the relay away survives a reload and is delivered once", "bun scripts/ui-send-once.ts"],
  [
    "hidden blocks, a line in the feed is one bare node in the doc, selecting takes it once, and Back to draft gives a failed line back, in Chromium and WebKit",
    "bun scripts/ui-doc-hidden.ts && bun scripts/ui-doc-hidden.ts --webkit",
  ],
  [
    "image copies, a Retina shot in the feed shows from a copy sized to its box and the doc mounts no second one, while the viewer, Save image and a drag get the original, in Chromium and WebKit",
    "bun scripts/ui-image-thumbs.ts || status=1\nbun scripts/ui-image-thumbs.ts --webkit || status=1",
  ],
  [
    "doc steady, tall lines sent below the fold keep their height when you scroll to them, in Chromium and WebKit",
    "bun scripts/ui-doc-steady.ts || status=1\nbun scripts/ui-doc-steady.ts --webkit || status=1",
  ],
  [
    "msg edit, an agent's edited message keeps its text on screen through every edit, in Chromium and WebKit",
    "bun scripts/ui-msg-edit.ts || status=1\nbun scripts/ui-msg-edit.ts --webkit || status=1",
  ],
  [
    "feed late picture, a picture that arrives after its line leaves the conversation where it was, at the bottom and scrolled up, in Chromium and WebKit",
    "bun scripts/ui-feed-late-image.ts || status=1\nbun scripts/ui-feed-late-image.ts --webkit || status=1",
  ],
  [
    "feed unread, lines posted while you sit in another room count on its row, open under the New line and clear when read, and scrolled up the button counts the new ones, in Chromium and WebKit",
    "bun scripts/ui-feed-unread.ts || status=1\nbun scripts/ui-feed-unread.ts --webkit || status=1",
  ],
  ["ui a busy thread doc never scrolls on its own, under the composer or while you read, in WebKit", "bun scripts/ui-doc-still.ts --dist ui/dist"],
  [
    "composer in a doc, late refusals keep the draft, PDFs, Edit in the composer, slow pasted images, the / menu and ⌘Enter, in Chromium and WebKit",
    'bun scripts/ui-composer-doc.ts &\nchromium=$!\nbun scripts/ui-composer-doc.ts --webkit &\nwebkit=$!\nstatus=0\nwait "$chromium" || status=1\nwait "$webkit" || status=1\nexit "$status"',
  ],
  ["edit an old message, ↑ on a long line from past the 400-message window opens it whole, and saving keeps it whole for everyone", "bun scripts/ui-edit-old.ts"],
];

const PARTS = ["send", "edit", "view"] as const;

type JobDef = { steps?: Step[]; strategy?: { matrix?: { part?: string[] } } };

function record(x: unknown): Record<string, unknown> | null {
  return x !== null && typeof x === "object" && !Array.isArray(x) ? (x as Record<string, unknown>) : null;
}

function stepOf(x: unknown): Step | null {
  const r = record(x);
  if (!r) return null;
  const name = r.name === undefined || typeof r.name === "string" ? r.name : null;
  const cond = r.if === undefined || typeof r.if === "string" ? r.if : null;
  const run = r.run === undefined || typeof r.run === "string" ? r.run : null;
  if (name === null || cond === null || run === null) return null;
  return { name, if: cond, run };
}

function jobDefs(doc: unknown): Map<string, JobDef> | null {
  const out = new Map<string, JobDef>();
  const jobs = record(record(doc)?.jobs);
  if (!jobs) return null;
  for (const [name, def] of Object.entries(jobs)) {
    const r = record(def);
    if (!r) return null;
    const rawSteps = r.steps === undefined ? [] : r.steps;
    if (!Array.isArray(rawSteps)) return null;
    const steps: Step[] = [];
    for (const raw of rawSteps) {
      const step = stepOf(raw);
      if (!step) return null;
      steps.push(step);
    }
    let strategy: JobDef["strategy"] | undefined;
    const matrix = record(record(r.strategy)?.matrix);
    if (matrix && matrix.part !== undefined) {
      if (!Array.isArray(matrix.part) || !matrix.part.every((x) => typeof x === "string")) return null;
      strategy = { matrix: { part: matrix.part as string[] } };
    }
    out.set(name, { steps, strategy });
  }
  return out;
}

const ciDoc: unknown = Bun.YAML.parse(await Bun.file(".github/workflows/ci.yml").text());
const parsed = jobDefs(ciDoc);
const failures: string[] = [];
const check = (what: string, ok: boolean) => {
  if (!ok) failures.push(what);
};

const ciokSteps = parsed?.get("ci-ok")?.steps;
const ciok = ciokSteps?.[0];
check("ci-ok exists with a first step", ciok !== undefined && ciokSteps !== undefined);
const fullRun = (ciokSteps ?? []).map((s) => s.run ?? "").join("\n");
check("ci-ok requires plan success", /plan\.result \/\/ "absent from needs"/.test(fullRun) !== false && /\.plan\.result/.test(fullRun));
check("ci-ok iterates the plan's selected keys, not needs", /\$plan \| to_entries\[\] \| select\(\.value == true\)/.test(fullRun));
check("ci-ok rejects unselected successes", /ran but not selected/.test(fullRun));

function verdict(plan: string, needs: string): { code: number; out: string } {
  const r = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", ciok?.run ?? "exit 9"], {
    env: { ...process.env, NEEDS: needs, PLAN: plan },
  });
  return { code: r.status ?? 1, out: `${r.stdout}${r.stderr}`.trim() };
}

const job = (result: string) => ({ result });
const needs = (entries: Record<string, string>) => JSON.stringify(Object.fromEntries(Object.entries(entries).map(([k, v]) => [k, job(v)])));
const FULLPLAN = JSON.stringify({
  static: true,
  "test-unit": true,
  "test-flows": true,
  build: true,
  doc: true,
  fuzz: true,
  shots: true,
  "shots-webkit-1": true,
  "shots-webkit-2": true,
  "desktop-mac": true,
  "desktop-linux": true,
  "desktop-distros": true,
  "cli-macos": true,
  ios: false,
  android: false,
});
const DOCPLAN = JSON.stringify({
  static: false,
  "test-unit": false,
  "test-flows": false,
  build: false,
  doc: true,
  fuzz: false,
  shots: false,
  "desktop-mac": false,
  "desktop-linux": false,
  "desktop-distros": false,
  "cli-macos": false,
  ios: false,
  android: false,
});

let v = verdict(
  FULLPLAN,
  needs({
    plan: "success",
    static: "success",
    "test-unit": "success",
    "test-flows": "success",
    build: "success",
    doc: "success",
    fuzz: "success",
    shots: "success",
    "shots-webkit-1": "success",
    "shots-webkit-2": "success",
    "desktop-mac": "success",
    "desktop-linux": "success",
    "desktop-distros": "success",
    "cli-macos": "success",
    ios: "skipped",
    android: "skipped",
  }),
);
check(`full green passes (${v.out})`, v.code === 0);
v = verdict(DOCPLAN, needs({ plan: "success", doc: "skipped" }));
check("selected doc skipped is rejected", v.code !== 0 && v.out.includes("doc: selected by plan, skipped"));
v = verdict(DOCPLAN, needs({ plan: "success", doc: "failure" }));
check("doc failure is rejected", v.code !== 0);
v = verdict(DOCPLAN, needs({ plan: "success", doc: "cancelled" }));
check("doc cancelled is rejected", v.code !== 0);
v = verdict(DOCPLAN, needs({ plan: "success", doc: "success", static: "skipped", "test-unit": "skipped", fuzz: "skipped" }));
check(`unselected skipped passes (${v.out})`, v.code === 0);
v = verdict(DOCPLAN, needs({ plan: "success" }));
check("selected doc absent from needs is rejected", v.code !== 0 && v.out.includes("absent from needs"));
v = verdict(DOCPLAN, needs({ plan: "failure" }));
check("failed plan is rejected", v.code !== 0);
v = verdict(DOCPLAN, needs({}));
check("plan absent from needs is rejected", v.code !== 0);
v = verdict("not json", needs({ plan: "success" }));
check("invalid plan selection is rejected", v.code !== 0);
v = verdict("{}", needs({ plan: "success" }));
check("empty selection object is rejected", v.code !== 0 && v.out.includes("invalid job selection"));
v = verdict('{"doc":"true"}', needs({ plan: "success", doc: "skipped" }));
check("non-boolean selection values are rejected", v.code !== 0 && v.out.includes("invalid job selection"));
v = verdict(DOCPLAN, needs({ plan: "success", doc: "success", fuzz: "success" }));
check("stray unselected success is rejected", v.code !== 0 && v.out.includes("fuzz: ran but not selected"));

const distrosPlan = JSON.stringify({
  static: false,
  "test-unit": false,
  "test-flows": false,
  build: false,
  doc: false,
  fuzz: false,
  shots: false,
  "desktop-mac": false,
  "desktop-linux": false,
  "desktop-distros": true,
  "cli-macos": false,
  ios: false,
  android: false,
});
v = verdict(distrosPlan, needs({ plan: "success", "desktop-distros": "skipped", "desktop-linux": "skipped" }));
check("dispatch naming distros without linux is rejected loudly", v.code !== 0 && v.out.includes("desktop-distros: selected by plan, skipped"));

const SHOTSPLAN = JSON.stringify({ ...JSON.parse(DOCPLAN), doc: false, shots: true, "shots-webkit-1": true, "shots-webkit-2": true });
const SHOTS_GREEN = { plan: "success", shots: "success", "shots-webkit-1": "success", "shots-webkit-2": "success" };
v = verdict(SHOTSPLAN, needs(SHOTS_GREEN));
check(`shots with both WebKit parts green passes (${v.out})`, v.code === 0);
v = verdict(SHOTSPLAN, needs({ plan: "success", shots: "success" }));
check("a green shots job does not stand in for its WebKit parts", v.code !== 0 && v.out.includes("shots-webkit-1: selected by plan, absent from needs"));
for (const webkitPart of ["shots-webkit-1", "shots-webkit-2"]) {
  v = verdict(SHOTSPLAN, needs(Object.fromEntries(Object.entries(SHOTS_GREEN).filter(([k]) => k !== webkitPart))));
  check(`${webkitPart} absent from needs is rejected`, v.code !== 0 && v.out.includes(`${webkitPart}: selected by plan, absent from needs`));
  v = verdict(SHOTSPLAN, needs({ ...SHOTS_GREEN, [webkitPart]: "skipped" }));
  check(`${webkitPart} skipped is rejected`, v.code !== 0 && v.out.includes(`${webkitPart}: selected by plan, skipped`));
  v = verdict(SHOTSPLAN, needs({ ...SHOTS_GREEN, [webkitPart]: "cancelled" }));
  check(`${webkitPart} cancelled is rejected`, v.code !== 0 && v.out.includes(`${webkitPart}: cancelled`));
}

const SHOTS_JOBS = ["shots", "shots-webkit-1", "shots-webkit-2"];
const shotsSteps = SHOTS_JOBS.map((name) => JSON.stringify(parsed?.get(name)?.steps ?? []));
check(
  "the Chromium job and both WebKit parts run one shared step list",
  shotsSteps.every((s) => s === shotsSteps[0] && s !== "[]"),
);
const ciJobs = record(record(ciDoc)?.jobs);
const shotsRaw = record(ciJobs?.shots);
const webkitParts = SHOTS_JOBS.slice(1).map((name) => record(record(record(ciJobs?.[name])?.strategy)?.matrix));
check("the WebKit parts are webkit 1 and webkit 2", webkitParts.map((m) => `${m?.engine}:${m?.part}`).join(" ") === "webkit:1 webkit:2");
const webkitChecks = new Map<string, string[]>();
for (const step of parsed?.get("shots")?.steps ?? []) {
  if (!step.run?.startsWith("bun scripts/") || step.if?.includes("matrix.engine == 'chromium'")) continue;
  const only = step.if?.match(/matrix\.part == '([12])'/)?.[1];
  const not = step.if?.match(/matrix\.part != '([12])'/)?.[1];
  const onParts = only ? [only] : not ? ["1", "2"].filter((p) => p !== not) : ["1", "2"];
  webkitChecks.set(step.name ?? step.run, onParts);
}
check(
  `every WebKit shots check runs on exactly one part (${[...webkitChecks]
    .filter(([, p]) => p.length !== 1)
    .map(([n]) => n.slice(0, 40))
    .join("; ")})`,
  webkitChecks.size > 0 && [...webkitChecks.values()].every((p) => p.length === 1),
);
const uploads = (Array.isArray(shotsRaw?.steps) ? shotsRaw.steps : []).map((s) => record(record(s)?.with)?.name).filter((n): n is string => typeof n === "string");
check(`each shots job uploads under its own artifact name (${uploads.join(", ")})`, uploads.length === 2 && uploads.includes("ui-shots") && uploads.includes("ui-shots-webkit-${{ matrix.part }}"));

const docJob = parsed?.get("doc");
const parts = docJob?.strategy?.matrix?.part ?? [];
check(`doc matrix parts are ${PARTS.join(",")}`, parts.length === PARTS.length && parts.every((p, i) => p === PARTS[i]));
const SETUP_STEPS = ["ui build", "ui harness build, with the plain-browser key store"];
const assignments = new Map<string, string>();
for (const step of docJob?.steps ?? []) {
  if (!step.name || SETUP_STEPS.includes(step.name)) continue;
  const known = DOC_TESTS.find(([name]) => name === step.name);
  check(`doc step "${step.name}" is in the inventory`, known !== undefined);
  if (!known || !step.run) continue;
  const flat = (s: string) => s.replace(/\s+/g, " ").trim();
  check(`doc step "${step.name}" runs its inventory command unchanged`, flat(step.run).includes(flat(known[1])));
  const m = step.if?.match(/matrix\.part == '([a-z]+)'/);
  const part = m?.[1];
  check(`doc step "${step.name}" is on exactly one part`, part !== undefined && parts.includes(part));
  if (part !== undefined) {
    check(`doc step "${step.name}" is assigned once`, !assignments.has(step.name));
    assignments.set(step.name, part);
  }
}
check(
  "every inventory test is on a leg",
  DOC_TESTS.every(([name]) => assignments.has(name)),
);
const perPart = new Map<string, number>();
for (const part of assignments.values()) perPart.set(part, (perPart.get(part) ?? 0) + 1);
check(
  `all three legs carry tests (${[...perPart.entries()].map(([p, n]) => `${p}:${n}`).join(" ")})`,
  parts.every((p) => (perPart.get(p) ?? 0) > 0),
);

function fixture(files: Record<string, string>, opts: { stamp?: boolean; withBase?: boolean } = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "cov-"));
  const run = (cmd: string[]) => spawnSync(cmd[0] ?? "", cmd.slice(1), { cwd: dir });
  const git = (...a: string[]) => run(["git", ...a]);
  git("init", "-q", "-b", "main", ".");
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  mkdirSync(join(dir, ".github"), { recursive: true });
  copyFileSync(".github/coverage.yml", join(dir, ".github/coverage.yml"));
  mkdirSync(join(dir, "scripts"), { recursive: true });
  copyFileSync("scripts/coverage-pick.sh", join(dir, "scripts/coverage-pick.sh"));
  mkdirSync(join(dir, "ui"), { recursive: true });
  writeFileSync(join(dir, "ui/a.ts"), "a");
  run(["touch", join(dir, "ui/a.ts")]);
  git("add", "-A");
  git("commit", "-qm", "base");
  if (opts.withBase !== false) git("update-ref", "refs/remotes/origin/main", "main");
  git("checkout", "-qb", "feature");
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  git("add", "-A");
  git("commit", "-qm", "change");
  if (opts.stamp) git("commit", "-q", "--allow-empty", "-m", "kiwi 2026.11.16");
  return dir;
}

function pickWith(files: Record<string, string>, args: string[] = [], stamp = false): string {
  const dir = fixture(files, { stamp });
  const r = spawnSync("bash", [join(dir, "scripts/coverage-pick.sh"), ...args], { cwd: dir });
  rmSync(dir, { recursive: true, force: true });
  return `${r.stdout}`.trim();
}

function pickWithoutBase(): string {
  const dir = fixture({ "ui/b.ts": "b" }, { withBase: false });
  const r = spawnSync("bash", [join(dir, "scripts/coverage-pick.sh")], { cwd: dir });
  rmSync(dir, { recursive: true, force: true });
  return `${r.stdout}`.trim();
}

const ALL_JOBS = "static test-unit test-flows build doc fuzz shots desktop-mac desktop-linux desktop-distros cli-macos";
check("ui-only diff drops cli-macos and distros", pickWith({ "ui/b.ts": "b" }) === ALL_JOBS.replace(" cli-macos", "").replace(" desktop-distros", ""));
check("ui and desktop diff runs everything but distros", pickWith({ "ui/b.ts": "b", "desktop/b.ts": "b" }) === ALL_JOBS.replace(" desktop-distros", ""));
check(
  "desktop-only diff drops doc, fuzz, shots and distros, keeping test-flows",
  pickWith({ "desktop/b.ts": "b" }) === ALL_JOBS.replace(" doc", "").replace(" fuzz", "").replace(" shots", "").replace(" desktop-distros", ""),
);
check(
  "a desktop source that flows tests import keeps test-flows",
  pickWith({ "desktop/src/keyring.ts": "k" }) === ALL_JOBS.replace(" doc", "").replace(" fuzz", "").replace(" shots", "").replace(" desktop-distros", ""),
);
check("an unclaimed file runs everything but distros", pickWith({ "README2.md": "b" }) === ALL_JOBS.replace(" desktop-distros", ""));
check("a release input runs everything", pickWith({ "ui/b.ts": "b" }, ["2026.11.15"]) === ALL_JOBS.replace(" desktop-distros", ""));
check("a stamp commit over a narrowed diff runs everything", pickWith({ "ui/b.ts": "b" }, [], true) === ALL_JOBS.replace(" desktop-distros", ""));
check("an unavailable main ref runs everything but distros", pickWithoutBase() === ALL_JOBS.replace(" desktop-distros", ""));
const covTable = Bun.YAML.parse(await Bun.file(".github/coverage.yml").text()) as { areas?: Record<string, { paths?: string[]; skip?: string[] }> };
check(
  "coverage table areas parse with paths and skips",
  covTable.areas !== undefined && Object.values(covTable.areas).every((a) => Array.isArray(a.paths) && Array.isArray(a.skip) && a.paths.length > 0),
);

if (failures.length > 0) {
  console.error(failures.map((f) => `FAIL: ${f}`).join("\n"));
  process.exit(1);
}
console.log(`ci-ok contract holds and the doc inventory is whole: ${DOC_TESTS.length} tests, one leg each (${[...perPart.entries()].map(([p, n]) => `${p} ${n}`).join(", ")})`);
