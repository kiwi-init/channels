#!/usr/bin/env bun
import { spawnSync } from "node:child_process";

if (process.argv.includes("--help")) {
  console.log(`Checks whether a branch merges cleanly with every other open pull request into the same base, in either order of
merging: for each open PR that changes a file this branch changes too, it fetches the PR's head and asks git merge-tree for
a three-way merge, then lists the PRs that would conflict and the files they conflict on. Exits 1 when any would.

  bun scripts/pr-pairs.ts [REF] [--base v2]

REF defaults to HEAD. Needs gh (signed in) and the origin remote on GitHub. Useful before opening a PR next to many
others that touch the same files (footprint budgets, ci.yml, AGENTS.md), so each one merges in any order.`);
  process.exit(0);
}

const flag = (name: string): string | undefined => {
  const at = process.argv.indexOf(name);
  return at > 0 ? process.argv[at + 1] : undefined;
};
const base = flag("--base") ?? "v2";
const ref = process.argv.slice(2).find((a, i, all) => !a.startsWith("--") && all[i - 1] !== "--base") ?? "HEAD";

function run(cmd: string, args: string[]): { code: number; out: string; err: string } {
  const r = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { code: r.status ?? 1, out: r.stdout ?? "", err: r.stderr ?? "" };
}

function must(cmd: string, args: string[]): string {
  const r = run(cmd, args);
  if (r.code !== 0) throw new Error(`${cmd} ${args.join(" ")} failed: ${(r.err || r.out).trim().slice(0, 500)}`);
  return r.out;
}

function pages<T>(path: string): T[] {
  const all: T[] = [];
  for (let page = 1; ; page++) {
    const got = JSON.parse(must("gh", ["api", `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`])) as T[];
    all.push(...got);
    if (got.length < 100) return all;
  }
}

const remote = must("git", ["remote", "get-url", "origin"]).trim();
const repo = /github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/.exec(remote)?.[1] ?? /\/git\/([^/]+\/[^/]+?)(?:\.git)?$/.exec(remote)?.[1];
if (!repo) throw new Error(`can't tell the GitHub repository from origin (${remote})`);

must("git", ["fetch", "--quiet", "origin", base]);
const mine = new Set(
  must("git", ["diff", "--name-only", `origin/${base}...${ref}`])
    .split("\n")
    .filter(Boolean),
);
if (!mine.size) {
  console.log(`${ref} changes nothing against origin/${base}`);
  process.exit(0);
}
const branch = run("git", ["rev-parse", "--abbrev-ref", ref]).out.trim();
const open = pages<{ number: number; title: string; head: { ref: string } }>(`repos/${repo}/pulls?state=open&base=${base}`).filter((p) => p.head.ref !== branch);

const conflicts: string[] = [];
let checked = 0;
for (const pr of open) {
  const theirs = pages<{ filename: string }>(`repos/${repo}/pulls/${pr.number}/files`).map((f) => f.filename);
  const shared = theirs.filter((f) => mine.has(f));
  if (!shared.length) continue;
  checked++;
  must("git", ["fetch", "--quiet", "origin", `pull/${pr.number}/head`]);
  const head = must("git", ["rev-parse", "FETCH_HEAD"]).trim();
  const merged = run("git", ["merge-tree", "--write-tree", "--name-only", "--no-messages", ref, head]);
  if (merged.code === 0) {
    console.log(`ok        #${pr.number} ${pr.title} (shares ${shared.join(", ")})`);
    continue;
  }
  if (merged.code !== 1) throw new Error(`git merge-tree failed for #${pr.number}: ${merged.err.trim()}`);
  const files = merged.out.split("\n").slice(1).filter(Boolean);
  conflicts.push(`#${pr.number}`);
  console.log(`CONFLICT  #${pr.number} ${pr.title}: ${files.join(", ")}`);
}

console.log(`\n${open.length} other open PRs into ${base}; ${checked} change a file ${ref} changes; ${conflicts.length} would conflict${conflicts.length ? `: ${conflicts.join(" ")}` : ""}`);
process.exit(conflicts.length ? 1 : 0);
