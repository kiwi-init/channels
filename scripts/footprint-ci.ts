#!/usr/bin/env bun
import { parseArgs } from "node:util";

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(`Reads the footprint workflow's latest finished run on a branch and prints, for each leg (Linux, Mac, Windows),
what broke its budget, what changed since the run before it, and the notes a user would notice. It reads the
report each job prints in its log, so nothing has to be downloaded.

  bun scripts/footprint-ci.ts                    the latest finished run on v2, compared with the one before
  bun scripts/footprint-ci.ts --branch NAME      another branch (a PR's head branch, for one)
  bun scripts/footprint-ci.ts --run ID           one run by id, compared with the finished run before it on its branch
  bun scripts/footprint-ci.ts --all              every measure, not only the broken, off-target and changed ones

A change is a measure that moved by more than 10% (and by more than 1 of its unit), or one whose verdict changed.
Needs gh, signed in.`);
  process.exit(0);
}

const REPO = "kiwi-init/channels";
const WORKFLOW = "footprint.yml";
const HEAD = "## Footprint: what a real user's computer carries";

export interface Row {
  verdict: "over" | "off" | "ok";
  metric: string;
  value: number;
  shown: string;
  budget: string;
}

export interface Leg {
  rows: Row[];
  notes: string[];
}

export const legName = (job: string): string => job.replace(/^footprint \/ /, "").replace(/\s*\(.*\)$/, "");

const stamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+Z ?/;

export function legOf(log: string): Leg | null {
  const lines = log.split(/\r?\n/).map((l) => l.replace(stamp, ""));
  const start = lines.findIndex((l) => l === HEAD);
  if (start < 0) return null;
  const rows: Row[] = [];
  const notes: string[] = [];
  let inNotes = false;
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith("##[") || line.startsWith("## ")) break;
    if (line.startsWith("### ")) {
      inNotes = line === "### Things a user would notice";
      continue;
    }
    if (inNotes && line.startsWith("- ")) notes.push(line.slice(2));
    const cells = line.split("|").map((c) => c.trim());
    if (cells.length < 7 || !cells[2]?.startsWith("`")) continue;
    const verdict = cells[1]!.includes("over") ? "over" : cells[1]!.includes("off") ? "off" : "ok";
    rows.push({ verdict, metric: cells[2]!.replaceAll("`", ""), value: Number.parseFloat(cells[3]!), shown: cells[3]!.replace(/\s+/g, " "), budget: cells[4]! });
  }
  return { rows, notes };
}

export function changes(now: Leg, before: Leg): string[] {
  const was = new Map(before.rows.map((r) => [r.metric, r]));
  const out: string[] = [];
  for (const r of now.rows) {
    const b = was.get(r.metric);
    if (!b) {
      out.push(`new measure \`${r.metric}\`: ${r.shown}`);
      continue;
    }
    const moved = Math.abs(r.value - b.value);
    const big = moved > 1 && moved > Math.abs(b.value) * 0.1;
    if (big || r.verdict !== b.verdict) out.push(`\`${r.metric}\`: ${b.shown} → ${r.shown}${r.verdict !== b.verdict ? ` (${b.verdict} → ${r.verdict})` : ""}`);
  }
  for (const b of before.rows) if (!now.rows.some((r) => r.metric === b.metric)) out.push(`\`${b.metric}\` no longer measured (was ${b.shown})`);
  return out;
}

function gh(path: string): string {
  const res = Bun.spawnSync(["gh", "api", path], { stdout: "pipe", stderr: "pipe" });
  if (res.exitCode !== 0) throw new Error(`gh api ${path}: ${res.stderr.toString().trim()}`);
  return res.stdout.toString();
}

interface Run {
  id: number;
  head_sha: string;
  head_branch: string;
  created_at: string;
  conclusion: string | null;
  html_url: string;
}

const finished = (branch: string): Run[] =>
  (JSON.parse(gh(`repos/${REPO}/actions/workflows/${WORKFLOW}/runs?branch=${encodeURIComponent(branch)}&status=completed&per_page=20`)) as { workflow_runs: Run[] }).workflow_runs.filter(
    (r) => r.conclusion === "success" || r.conclusion === "failure",
  );

function legsOf(run: Run): Map<string, Leg | null> {
  const jobs = (JSON.parse(gh(`repos/${REPO}/actions/runs/${run.id}/jobs?per_page=50`)) as { jobs: { id: number; name: string; conclusion: string | null }[] }).jobs;
  const legs = new Map<string, Leg | null>();
  for (const job of jobs) {
    if (job.conclusion === "skipped" || job.conclusion === "cancelled") continue;
    let log = "";
    try {
      log = gh(`repos/${REPO}/actions/jobs/${job.id}/logs`);
    } catch {
      // Logs expire or a job never started: the leg shows as "no report".
    }
    legs.set(legName(job.name), legOf(log));
  }
  return legs;
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { branch: { type: "string", default: "v2" }, run: { type: "string" }, all: { type: "boolean", default: false } } });
  let runs: Run[];
  if (values.run) {
    const one = JSON.parse(gh(`repos/${REPO}/actions/runs/${values.run}`)) as Run;
    runs = [one, ...finished(one.head_branch).filter((r) => r.created_at < one.created_at)];
  } else runs = finished(values.branch!);
  const [now, before] = runs;
  if (!now) throw new Error(`footprint-ci: no finished footprint run on ${values.branch}`);
  const legs = legsOf(now);
  const prior = before ? legsOf(before) : new Map<string, Leg | null>();
  console.log(`Footprint run ${now.id} on ${now.head_branch} at ${now.head_sha.slice(0, 7)} (${now.created_at}, ${now.conclusion}): ${now.html_url}`);
  if (before) console.log(`compared with run ${before.id} at ${before.head_sha.slice(0, 7)} (${before.created_at})`);
  for (const [name, leg] of legs) {
    console.log(`\n### ${name}`);
    if (!leg) {
      console.log("no report in this job's log (it failed before measuring, or its log expired)");
      continue;
    }
    const shown = values.all ? leg.rows : leg.rows.filter((r) => r.verdict !== "ok");
    for (const r of shown) console.log(`${r.verdict === "over" ? "OVER" : r.verdict === "off" ? "off " : "ok  "}  ${r.metric.padEnd(28)} ${r.shown.padEnd(18)} budget ${r.budget}`);
    if (!leg.rows.some((r) => r.verdict === "over")) console.log("no budget broken");
    const old = prior.get(name);
    if (old) {
      const moved = changes(leg, old);
      console.log(moved.length ? `changed since the run before:\n${moved.map((m) => `  ${m}`).join("\n")}` : "nothing changed since the run before");
    }
    if (leg.notes.length) console.log(`notes:\n${leg.notes.map((n) => `  - ${n}`).join("\n")}`);
  }
}

if (import.meta.main) await main();
