// Parity of the Rust `channels` (rust/) with the TypeScript kiwi, measured by the TS CLI tests.
//
// Every test file that runs `kiwi` through test/owner.ts kiwiCmd runs twice: as it is (the TS CLI
// and daemon), and with KIWI_PARITY_BIN set, which sends each `kiwi ARGS` to the Rust binary and its
// daemon (test/parity-cli.ts). The tests' own expectations on text and --json output are the diff.
// The report lists the tests that pass on TS and fail on Rust, and every command the Rust daemon
// answered with "isn't in the Rust daemon yet". It exits 1 when a test that isn't in
// test/parity-known.ts fails twice, when Rust doesn't answer a call of the app, or when a file gave no complete result twice.
//
//   bun scripts/rust-parity.ts [--bin rust/target/release/channels] [--out DIR] [--jobs N] [--only a,b]
//
// Without --bin it builds rust/ (cargo build --release -p channels). The owner's verbs (create,
// approve, ...) stay on test/owner-cli.ts in both runs: they are the app's, not the CLI's.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { ownHome } from "../test/kiwi-home.ts";
import { KNOWN } from "../test/parity-known.ts";
import { type AppCall, comparedNothing, type FileRun, isRed, judge, measure, readRun, type Run, verdictOf, wantsRepeat, wholeNumber } from "./parity-rule.ts";

const root = resolve(import.meta.dir, "..");
const { values } = parseArgs({
  options: {
    bin: { type: "string" },
    out: { type: "string", default: join(root, "parity-report") },
    jobs: { type: "string", default: "3" },
    only: { type: "string" },
    timeout: { type: "string", default: "600" },
  },
});
const jobs = wholeNumber("jobs", values.jobs);
const timeoutMs = wholeNumber("timeout", values.timeout) * 1000;
const out = resolve(values.out);

function rustBin(): string {
  if (values.bin) return resolve(values.bin);
  const r = spawnSync("cargo", ["build", "--release", "--locked", "-p", "channels"], { cwd: join(root, "rust"), stdio: "inherit", env: { ...process.env, CARGO_INCREMENTAL: "0" } });
  if (r.status !== 0) throw new Error("rust-parity: cargo build failed");
  return join(root, "rust", "target", "release", "channels");
}
const bin = rustBin();
if (!existsSync(bin)) throw new Error(`rust-parity: no binary at ${bin}`);

const USES = /\bkiwiCmd\b|\bcreateHeadlessE2e\b/;
const only = values.only?.split(",").map((s) => s.trim());
const files = readdirSync(join(root, "test"))
  .filter((f) => f.endsWith(".test.ts") && USES.test(readFileSync(join(root, "test", f), "utf8")))
  .filter((f) => !only || only.some((o) => f.includes(o)))
  .sort();
if (!files.length) throw new Error("rust-parity: no test file to compare");
mkdirSync(out, { recursive: true });
rmSync(join(out, "calls.jsonl"), { force: true });

function runFile(file: string, mode: "ts" | "rust", nth: string): Promise<Run> {
  const report = join(out, "junit", `${file}.${mode}${nth}.xml`);
  mkdirSync(join(out, "junit"), { recursive: true });
  rmSync(report, { force: true });
  const env: NodeJS.ProcessEnv = { ...process.env, KIWI_PARITY_TEST: file };
  if (mode === "rust") Object.assign(env, { KIWI_PARITY_BIN: bin, KIWI_PARITY_LOG: join(out, "calls.jsonl") });
  else delete env["KIWI_PARITY_BIN"];
  return new Promise((done) => {
    const p = spawn(process.execPath, ["test", `test/${file}`, "--reporter=junit", `--reporter-outfile=${report}`, "--timeout", "60000"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
    let tail = "";
    let error: string | undefined;
    const keep = (b: Buffer) => (tail = (tail + b.toString()).slice(-3000));
    p.stdout.on("data", keep);
    p.stderr.on("data", keep);
    p.on("error", (err) => (error = err.message));
    const timer = setTimeout(() => p.kill("SIGKILL"), timeoutMs);
    p.on("close", (code, signal) => {
      clearTimeout(timer);
      const run = readRun({ xml: existsSync(report) ? readFileSync(report, "utf8") : null, code, signal, error });
      const last = tail.trim().split("\n").slice(-3).join(" / ").slice(0, 400);
      done(run.kind === "measured" || !last ? run : { ...run, why: `${run.why} (${last})` });
    });
  });
}

const results: FileRun[] = [];
let next = 0;
async function worker(): Promise<void> {
  for (let i; (i = next++) < files.length;) {
    const file = files[i]!;
    const ts = await measure((again) => runFile(file, "ts", again ? ".retry" : ""));
    const rust = await measure((again) => runFile(file, "rust", again ? ".retry" : ""));
    const rustAgain = wantsRepeat({ file, ts, rust }, KNOWN) ? await measure((again) => runFile(file, "rust", again ? ".again.retry" : ".again")) : null;
    results.push({ file, ts, rust, rustAgain });
    const passed = (run: Run) => (run.kind === "measured" ? `${run.cases.filter((c) => c.outcome === "passed").length}/${run.cases.length}` : "not measured");
    console.log(`${file}: ts ${passed(ts)}, rust ${passed(rust)}${rustAgain ? `, again ${passed(rustAgain)}` : ""}`);
  }
}
await Promise.all(Array.from({ length: jobs }, worker));
results.sort((a, b) => a.file.localeCompare(b.file));

// Commands the Rust daemon doesn't answer yet, from the calls the tests made.
type Call = { test: string; args: string[]; code: number; stdout: string; stderr: string };
const calls: Call[] = existsSync(join(out, "calls.jsonl"))
  ? readFileSync(join(out, "calls.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Call)
  : [];
const command = (args: string[]) => {
  const words: string[] = [];
  for (let i = 0; i < args.length && words.length < 2; i++) {
    const a = args[i]!;
    if (a.startsWith("-")) {
      if (!/^--(json|yes|open|now|for-me|all|global|here)$/.test(a) && !a.includes("=")) i++;
      continue;
    }
    words.push(a);
    if (!/^(task|msg|memory|lock|schedule|daemon|agent|room|doc|hooks|seat|people|review|ops|tools)$/.test(a)) break;
  }
  return words.join(" ") || "(bare)";
};
const notYet = new Map<string, { n: number; tests: Set<string>; said: string }>();
const failedCalls = new Map<string, { n: number; tests: Set<string>; said: string }>();
for (const c of calls) {
  const said = (c.stderr || c.stdout).trim().split("\n")[0] ?? "";
  const key = command(c.args) + (c.args.includes("--json") ? " --json" : "");
  const into = /isn't in the Rust daemon yet/.test(c.stdout + c.stderr) ? notYet : c.code !== 0 ? failedCalls : null;
  if (!into) continue;
  const e = into.get(key) ?? { n: 0, tests: new Set<string>(), said };
  e.n++;
  e.tests.add(c.test);
  into.set(key, e);
}

// The calls the Electron app itself makes (desktop/src/ipc, packages/core/src/agent-start.ts), asked
// of the Rust CLI in a throwaway home: the shapes it must accept once the app carries it. Whether the
// reply is right is the tests' part; this only catches a refused flag or command, or no reply at all.
const APP_CALLS: string[][] = [
  ["doctor", "--json"],
  ["up", "--json"],
  ["up", "--dry-run", "--json"],
  ["up", "--reports", "r1", "--json"],
  ["hooks", "status", "--json"],
  ["spawn", "--code", "mc2-parity", "--as", "parity-fox", "--folder", root, "--invite", "x", "--harness", "claude", "--nick", "Parity", "--relay", "http://127.0.0.1:9", "--json"],
  ["run", "--stop", "--code", "mc2-parity", "--as", "parity-fox", "--json"],
  ["run", "--switch", "codex", "--code", "mc2-parity", "--as", "parity-fox", "--json"],
];
const appCalls: AppCall[] = [];
{
  const home = join(out, "app-home");
  mkdirSync(home, { recursive: true });
  // HOME too: nothing here may touch this computer's own ~/.claude or shell profile.
  const env = ownHome({ ...process.env, KIWI_HOME: home, HOME: home, USERPROFILE: home });
  for (const args of [["daemon", "start"], ...APP_CALLS]) {
    const r = spawnSync(bin, args, { env, encoding: "utf8", timeout: 20_000 });
    appCalls.push(verdictOf(args, { stdout: r.stdout ?? "", stderr: r.stderr ?? "", code: r.status, signal: r.signal, error: r.error?.message }));
  }
  spawnSync(bin, ["daemon", "stop"], { env, encoding: "utf8" });
}

const v = judge({ files, whole: !only, runs: results, known: KNOWN, calls: appCalls });
const red = isRed(v);
const said = (message: string) => `  - ${message.split("\n").slice(0, 4).join(" / ").slice(0, 400)}`;
const md: string[] = [];
const section = (title: string, lines: string[]): void => {
  if (lines.length) md.push(`## ${title} (${lines.filter((l) => l.startsWith("- ")).length})`, "", ...lines, "");
};
const used = ([k, e]: [string, { n: number; tests: Set<string>; said: string }]) => `- \`${k}\`: ${e.n} calls in ${[...e.tests].join(", ")}. Said: ${e.said.slice(0, 160)}`;
const mostFirst = (all: typeof notYet) => [...all].sort((a, b) => b[1].n - a[1].n).map(used);
md.push(`# Rust parity: ${red ? "RED" : "green"}`, "");
md.push(
  `Binary: \`${bin}\`. ${files.length} test files, ${v.tsPassed} tests pass on TS, ${v.rustPassed} of them also pass on Rust (${v.tsPassed ? Math.round((v.rustPassed / v.tsPassed) * 100) : 0}%). ${v.known.length} differ as listed in test/parity-known.ts.`,
  "",
);
section(
  "Red: fail twice on Rust and not on TS, not on the list",
  v.unknown.flatMap((d) => [`- ${d.file}: ${d.test}`, said(d.message)]),
);
section(
  "Red: calls of the app that Rust doesn't answer",
  v.refused.map((c) => `- ${c.verdict}: \`kiwi ${c.args.join(" ")}\`: ${c.said}`),
);
section(
  "Red: files without a complete result, tried twice",
  v.unmeasured.map((u) => `- ${u.file}: ${u.why.replaceAll("\n", " / ")}`),
);
section("Red: nothing was compared", comparedNothing(v) ? ["- no test passed on TS and ran on Rust"] : []);
section(
  "Take these off the list: they pass on Rust",
  v.passesAgain.map((k) => `- ${k.file}: ${k.test}`),
);
section(
  "Take these off the list: no such test, or it is skipped",
  v.gone.map((k) => `- ${k.file}: ${k.test}`),
);
section(
  "Differ in one of two Rust runs",
  v.onlyOnce.flatMap((d) => [`- ${d.file}: ${d.test}: first ${d.first}, then ${d.second}`, said(d.message)]),
);
section(
  "Known differences",
  v.known.flatMap((k) => [`- ${k.file}: ${k.test}`, `  - wrong: ${k.wrong}. ${k.why}${k.second === "not run" ? "" : ` First ${k.first}, then ${k.second}.`}`, said(k.message)]),
);
section(
  "Fail on TS, so not compared",
  v.failsOnTs.flatMap((d) => [`- ${d.file}: ${d.test}`, said(d.message)]),
);
section(
  "Left out on Rust: tests of the TS kiwi's own insides",
  v.leftOut.map((l) => `- ${l.file}: ${l.test}`),
);
section("Commands the Rust daemon doesn't answer yet", mostFirst(notYet));
section("Other commands that failed on Rust", mostFirst(failedCalls));
writeFileSync(join(out, "report.md"), md.join("\n") + "\n");
const plain = (all: typeof notYet) => Object.fromEntries([...all].map(([k, e]) => [k, { ...e, tests: [...e.tests] }]));
writeFileSync(join(out, "report.json"), JSON.stringify({ red, bin, ...v, appCalls, notYet: plain(notYet), failedCalls: plain(failedCalls) }, null, 2));
console.log(`\n${join(out, "report.md")}: ${red ? "RED" : "green"}, ${v.rustPassed}/${v.tsPassed} TS-passing tests pass on Rust, ${v.known.length} known differences, ${v.unknown.length} new`);
process.exitCode = red ? 1 : 0;
