import { spawnSync } from "node:child_process";
import { mkdtempSync, copyFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { asCommands, PARTS as LISTS } from "./ui-checks.ts";

type Step = { name?: string; if?: string; run?: string };

const DOC_SCRIPTS: string[] = [
  "bun scripts/ui-doc-replay.ts --chromium --second-window --rounds=2",
  "bun scripts/ui-send-scroll.ts",
  "bun scripts/ui-doc-follow.ts",
  "bun scripts/ui-rail-needs.ts",
  "bun scripts/ui-meadow.ts",
  "bun scripts/ui-doc-image-order.ts",
  "bun scripts/ui-send-once.ts",
  "bun scripts/ui-doc-hidden.ts",
  "bun scripts/ui-doc-hidden.ts --webkit",
  "bun scripts/ui-image-thumbs.ts",
  "bun scripts/ui-image-thumbs.ts --webkit",
  "bun scripts/ui-doc-steady.ts",
  "bun scripts/ui-doc-steady.ts --webkit",
  "bun scripts/ui-msg-edit.ts",
  "bun scripts/ui-msg-edit.ts --webkit",
  "bun scripts/ui-feed-late-image.ts",
  "bun scripts/ui-feed-late-image.ts --webkit",
  "bun scripts/ui-feed-unread.ts",
  "bun scripts/ui-feed-unread.ts --webkit",
  "bun scripts/ui-doc-still.ts --dist ui/dist",
  "bun scripts/ui-composer-doc.ts",
  "bun scripts/ui-composer-doc.ts --webkit",
  "bun scripts/ui-edit-old.ts",
];

const PARTS = ["send", "edit"] as const;

type JobDef = { steps?: Step[]; strategy?: { matrix?: { part?: string[]; engine?: string[] } } };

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
    if (matrix) {
      const part = Array.isArray(matrix.part) && matrix.part.every((x) => typeof x === "string") ? (matrix.part as string[]) : undefined;
      const engine = Array.isArray(matrix.engine) && matrix.engine.every((x) => typeof x === "string") ? (matrix.engine as string[]) : undefined;
      if (part || engine) strategy = { matrix: { ...(part ? { part } : {}), ...(engine ? { engine } : {}) } };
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
  "desktop-mac": false,
  "desktop-linux": true,
  "cli-macos": false,
  shots: false,
  "desktop-distros": false,
  ios: false,
  android: false,
  "desktop-windows": false,
  "desktop-el-pack": false,
  "update-keeps-mac": false,
});
const DOCPLAN = JSON.stringify({
  static: false,
  "test-unit": false,
  "test-flows": false,
  build: false,
  doc: true,
  fuzz: false,
  "desktop-mac": false,
  "desktop-linux": false,
  "cli-macos": false,
  shots: false,
  "desktop-distros": false,
  ios: false,
  android: false,
  "desktop-windows": false,
  "desktop-el-pack": false,
  "update-keeps-mac": false,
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
    "desktop-mac": "skipped",
    "desktop-linux": "success",
    "cli-macos": "skipped",
    shots: "skipped",
    "desktop-distros": "skipped",
    ios: "skipped",
    android: "skipped",
    "desktop-windows": "skipped",
    "desktop-el-pack": "skipped",
    "update-keeps-mac": "skipped",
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
v = verdict(JSON.stringify({ ...JSON.parse(DOCPLAN), doc: false }), needs({ plan: "success", doc: "skipped" }));
check(`a plan that selects nothing passes (${v.out})`, v.code === 0);
v = verdict('{"doc":"true"}', needs({ plan: "success", doc: "skipped" }));
check("non-boolean selection values are rejected", v.code !== 0 && v.out.includes("invalid job selection"));
v = verdict(DOCPLAN, needs({ plan: "success", doc: "success", fuzz: "success" }));
check("stray unselected success is rejected", v.code !== 0 && v.out.includes("fuzz: ran but not selected"));

const macPlan = JSON.stringify({ ...JSON.parse(DOCPLAN), doc: false, "desktop-mac": true });
v = verdict(macPlan, needs({ plan: "success", "desktop-mac": "failure" }));
check("a Mac job started by hand still fails ci-ok when it fails", v.code !== 0 && v.out.includes("desktop-mac: failure"));

const distrosPlan = JSON.stringify({ ...JSON.parse(DOCPLAN), doc: false, "desktop-distros": true });
v = verdict(distrosPlan, needs({ plan: "success", "desktop-distros": "skipped", "desktop-linux": "skipped" }));
check("dispatch naming distros without linux is rejected loudly", v.code !== 0 && v.out.includes("desktop-distros: selected by plan, skipped"));

const shotsJob = parsed?.get("shots");
check("shots job runs chromium and webkit", shotsJob?.strategy?.matrix?.engine?.join(",") === "chromium,webkit");
const ciJobs = record(record(ciDoc)?.jobs);
const shotsRaw = record(ciJobs?.shots);
const uploads = (Array.isArray(shotsRaw?.steps) ? shotsRaw.steps : []).map((s) => record(record(s)?.with)?.name).filter((n): n is string => typeof n === "string");
check(`shots job uploads under chromium and webkit artifact names (${uploads.join(", ")})`, uploads.length === 2 && uploads.includes("ui-shots") && uploads.includes("ui-shots-webkit"));

const docJob = parsed?.get("doc");
const parts = docJob?.strategy?.matrix?.part ?? [];
check(`doc matrix parts are ${PARTS.join(",")}`, parts.length === PARTS.length && parts.every((p, i) => p === PARTS[i]));
const partLines = new Map<string, string[]>();
for (const part of PARTS) partLines.set(part, []);
for (const step of docJob?.steps ?? []) {
  const m = step.if?.match(/matrix\.part == '([a-z]+)'/);
  const part = m?.[1];
  if (!part || !step.run || step.if?.includes("doc_still_loops != ''")) continue;
  const cmds = step.run.split("\n").flatMap((line) => {
    const list = Object.entries(LISTS).find(([name]) => line.trim() === `bun scripts/ui-checks.ts --part ${name}`);
    return list ? asCommands(list[1]).split("\n") : [];
  });
  partLines.set(part, [...(partLines.get(part) ?? []), ...cmds]);
}
for (const cmd of DOC_SCRIPTS) {
  const inParts = PARTS.filter((p) => (partLines.get(p) ?? []).includes(cmd));
  check(`doc command "${cmd}" is assigned to exactly one leg (found: ${inParts.join(",") || "none"})`, inParts.length === 1);
}
check(
  `all doc legs carry tests (${PARTS.map((p) => `${p}:${(partLines.get(p) ?? []).length}`).join(" ")})`,
  PARTS.every((p) => (partLines.get(p) ?? []).length > 0),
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

const ALL_JOBS = "static test-unit test-flows build doc fuzz desktop-linux";
check("ui-only diff runs everything", pickWith({ "ui/b.ts": "b" }) === ALL_JOBS);
check("ui and desktop diff runs everything", pickWith({ "ui/b.ts": "b", "desktop/b.ts": "b" }) === ALL_JOBS);
check("desktop-only diff drops doc and fuzz, keeping test-flows", pickWith({ "desktop/b.ts": "b" }) === ALL_JOBS.replace(" doc", "").replace(" fuzz", ""));
check("a desktop source that flows tests import keeps test-flows", pickWith({ "desktop/src/keyring.ts": "k" }) === ALL_JOBS.replace(" doc", "").replace(" fuzz", ""));
check("an unclaimed file runs everything", pickWith({ "README2.md": "b" }) === ALL_JOBS);
check("a release input runs everything", pickWith({ "ui/b.ts": "b" }, ["2026.11.15"]) === ALL_JOBS);
check("a stamp commit over a narrowed diff runs everything", pickWith({ "ui/b.ts": "b" }, [], true) === ALL_JOBS);
check("an unavailable main ref runs everything", pickWithoutBase() === ALL_JOBS);
const covTable = Bun.YAML.parse(await Bun.file(".github/coverage.yml").text()) as { areas?: Record<string, { paths?: string[]; skip?: string[] }> };
check(
  "coverage table areas parse with paths and skips",
  covTable.areas !== undefined && Object.values(covTable.areas).every((a) => Array.isArray(a.paths) && Array.isArray(a.skip) && a.paths.length > 0),
);

if (failures.length > 0) {
  console.error(failures.map((f) => `FAIL: ${f}`).join("\n"));
  process.exit(1);
}
console.log(`ci-ok contract holds and the doc inventory is whole: ${DOC_SCRIPTS.length} commands across ${PARTS.map((p) => `${p} ${(partLines.get(p) ?? []).length}`).join(", ")}`);
