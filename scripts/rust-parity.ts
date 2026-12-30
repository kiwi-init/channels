// Parity of the Rust `channels` (rust/) with the TypeScript kiwi, measured by the TS CLI tests.
//
// Every test file that runs `kiwi` through test/owner.ts kiwiCmd runs twice: as it is (the TS CLI
// and daemon), and with KIWI_PARITY_BIN set, which sends each `kiwi ARGS` to the Rust binary and its
// daemon (test/parity-cli.ts). The tests' own expectations on text and --json output are the diff.
// The report lists the tests that pass on TS and fail on Rust, and every command the Rust daemon
// answered with "isn't in the Rust daemon yet".
//
//   bun scripts/rust-parity.ts [--bin rust/target/release/channels] [--out DIR] [--jobs N] [--only a,b]
//
// Without --bin it builds rust/ (cargo build --release -p channels). The owner's verbs (create,
// approve, ...) stay on test/owner-cli.ts in both runs: they are the app's, not the CLI's.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { ownHome } from "../test/kiwi-home.ts";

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
const out = resolve(values.out!);
mkdirSync(out, { recursive: true });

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

type Case = { name: string; ok: boolean; skipped: boolean; message: string };

function junit(file: string): Case[] {
  if (!existsSync(file)) return [];
  const xml = readFileSync(file, "utf8");
  const cases: Case[] = [];
  const re = /<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g;
  for (let m; (m = re.exec(xml));) {
    const attr = (k: string) => new RegExp(`\\b${k}="([^"]*)"`).exec(m![1]!)?.[1] ?? "";
    const body = m[3] ?? "";
    const fail = /<(failure|error)\b([^>]*)>?([\s\S]*?)(<\/(failure|error)>|\/>)/.exec(body);
    const unesc = (s: string) =>
      s
        .replace(/&quot;/g, '"')
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&#10;/g, "\n")
        .replace(/&amp;/g, "&");
    cases.push({
      name: unesc(`${attr("classname")} > ${attr("name")}`),
      ok: !fail,
      skipped: /<skipped\b/.test(body),
      message: fail
        ? unesc((/message="([^"]*)"/.exec(fail[2] ?? "")?.[1] ?? "") + "\n" + (fail[3] ?? ""))
            .trim()
            .slice(0, 1500)
        : "",
    });
  }
  return cases;
}

function runFile(file: string, mode: "ts" | "rust"): Promise<{ cases: Case[]; code: number | null; tail: string }> {
  const report = join(out, "junit", `${file}.${mode}.xml`);
  mkdirSync(join(out, "junit"), { recursive: true });
  const env: NodeJS.ProcessEnv = { ...process.env, KIWI_PARITY_TEST: file };
  if (mode === "rust") Object.assign(env, { KIWI_PARITY_BIN: bin, KIWI_PARITY_LOG: join(out, "calls.jsonl") });
  else delete env["KIWI_PARITY_BIN"];
  return new Promise((done) => {
    const p = spawn(process.execPath, ["test", `test/${file}`, "--reporter=junit", `--reporter-outfile=${report}`, "--timeout", "60000"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
    let tail = "";
    const keep = (b: Buffer) => (tail = (tail + b.toString()).slice(-3000));
    p.stdout.on("data", keep);
    p.stderr.on("data", keep);
    const timer = setTimeout(() => p.kill("SIGKILL"), Number(values.timeout) * 1000);
    p.on("close", (code) => {
      clearTimeout(timer);
      done({ cases: junit(report), code, tail });
    });
  });
}

type FileResult = { file: string; ts: Case[]; rust: Case[]; tsCode: number | null; rustCode: number | null; rustTail: string };
const results: FileResult[] = [];
let next = 0;
async function worker(): Promise<void> {
  for (let i; (i = next++) < files.length;) {
    const file = files[i]!;
    const [ts, rust] = [await runFile(file, "ts"), await runFile(file, "rust")];
    const f = { file, ts: ts.cases, rust: rust.cases, tsCode: ts.code, rustCode: rust.code, rustTail: rust.tail };
    results.push(f);
    const bad = rust.cases.filter((c) => !c.ok).length;
    console.log(`${file}: ts ${ts.cases.filter((c) => c.ok).length}/${ts.cases.length}, rust ${rust.cases.length - bad}/${rust.cases.length}`);
  }
}
await Promise.all(Array.from({ length: Math.max(1, Number(values.jobs)) }, worker));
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

const mismatches: { file: string; name: string; message: string }[] = [];
const broken: { file: string; why: string }[] = [];
const leftOut: { file: string; name: string }[] = [];
let tsPass = 0;
let rustPass = 0;
for (const r of results) {
  const rust = new Map(r.rust.map((c) => [c.name, c]));
  if (r.ts.length && !r.rust.length) broken.push({ file: r.file, why: `the Rust run reported no tests (exit ${r.rustCode}): ${r.rustTail.trim().split("\n").slice(-3).join(" / ")}` });
  for (const c of r.ts) {
    if (!c.ok || c.skipped) continue;
    const rc = rust.get(c.name);
    // A test that skips itself in the Rust run checks the TS kiwi's own insides (a file format,
    // a Bun preload): it is listed, not counted.
    if (rc?.skipped) {
      leftOut.push({ file: r.file, name: c.name });
      continue;
    }
    tsPass++;
    if (rc?.ok) rustPass++;
    else if (rc) mismatches.push({ file: r.file, name: c.name, message: rc.message });
  }
}

// The calls the Electron app itself makes (desktop/src/ipc, packages/core/src/agent-start.ts), asked
// of the Rust CLI in a throwaway home: the shapes it must accept once the app carries it. Whether the
// reply is right is the tests' part; this only catches a refused flag or command.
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
const appCalls: { args: string[]; verdict: "refused" | "not yet" | "answered"; said: string }[] = [];
{
  const home = join(out, "app-home");
  mkdirSync(home, { recursive: true });
  // HOME too: nothing here may touch this computer's own ~/.claude or shell profile.
  const env = ownHome({ ...process.env, KIWI_HOME: home, HOME: home, USERPROFILE: home });
  spawnSync(bin, ["daemon", "start"], { env, encoding: "utf8" });
  for (const args of APP_CALLS) {
    const r = spawnSync(bin, args, { env, encoding: "utf8", timeout: 20_000 });
    const text = `${r.stdout ?? ""}${r.stderr ?? ""}`;
    const said = text.split("\n").find((l) => l.trim() && !/ is now `/.test(l)) ?? "";
    const verdict = /isn't in the Rust daemon yet/.test(text) ? "not yet" : /^error: (unexpected argument|unrecognized subcommand)/m.test(text) ? "refused" : "answered";
    appCalls.push({ args, verdict, said: said.trim().slice(0, 200) });
  }
  spawnSync(bin, ["daemon", "stop"], { env, encoding: "utf8" });
}

const md: string[] = [];
md.push(`# Rust parity report`, "");
md.push(`Binary: \`${bin}\`. ${files.length} test files, ${tsPass} tests pass on TS, ${rustPass} of them also pass on Rust (${tsPass ? Math.round((rustPass / tsPass) * 100) : 0}%).`, "");
if (leftOut.length) {
  md.push(`## Left out on Rust: tests of the TS kiwi's own insides (${leftOut.length})`, "");
  for (const l of leftOut) md.push(`- ${l.file}: ${l.name}`);
  md.push("");
}
md.push(`## The app's own calls (${appCalls.filter((c) => c.verdict !== "answered").length} of ${appCalls.length} not answered)`, "");
for (const c of appCalls) md.push(`- ${c.verdict === "answered" ? "ok" : c.verdict}: \`kiwi ${c.args.join(" ")}\`${c.verdict === "answered" ? "" : `: ${c.said}`}`);
md.push("");
md.push(`## Commands the Rust daemon doesn't answer yet (${notYet.size})`, "");
for (const [k, e] of [...notYet].sort((a, b) => b[1].n - a[1].n)) md.push(`- \`${k}\`: ${e.n} calls in ${[...e.tests].join(", ")}. Said: ${e.said.slice(0, 160)}`);
md.push("", `## Other commands that failed on Rust (${failedCalls.size})`, "");
for (const [k, e] of [...failedCalls].sort((a, b) => b[1].n - a[1].n)) md.push(`- \`${k}\`: ${e.n} calls in ${[...e.tests].join(", ")}. Said: ${e.said.slice(0, 160)}`);
md.push("", `## Tests that pass on TS and fail on Rust (${mismatches.length})`, "");
for (const m of mismatches) md.push(`- ${m.file}: ${m.name}`, `  - ${m.message.split("\n").slice(0, 4).join(" / ").slice(0, 400)}`);
if (broken.length) {
  md.push("", `## Files whose Rust run didn't finish (${broken.length})`, "");
  for (const b of broken) md.push(`- ${b.file}: ${b.why.slice(0, 400)}`);
}
writeFileSync(join(out, "report.md"), md.join("\n") + "\n");
writeFileSync(
  join(out, "report.json"),
  JSON.stringify(
    {
      bin,
      tsPass,
      rustPass,
      appCalls,
      notYet: Object.fromEntries([...notYet].map(([k, e]) => [k, { ...e, tests: [...e.tests] }])),
      failedCalls: Object.fromEntries([...failedCalls].map(([k, e]) => [k, { ...e, tests: [...e.tests] }])),
      mismatches,
      broken,
      leftOut,
    },
    null,
    2,
  ),
);
console.log(`\n${join(out, "report.md")}: ${rustPass}/${tsPass} TS-passing tests pass on Rust, ${notYet.size} commands not in the Rust daemon yet`);
