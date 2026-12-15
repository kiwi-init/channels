import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentWorktrees, removeWorktree, SWEEP_IDLE_MS, sweepWorktrees, underAgents } from "../src/headless/worktrees.ts";

let root = "";
let agents = "";
let main = "";

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "init.defaultBranch=main", ...args], { cwd, stdio: "pipe" }).toString();

const tree = (group: string, handle: string): string => {
  const dir = join(agents, group, handle);
  git(main, "worktree", "add", "-q", "-b", `kiwi/${handle}`, dir);
  return dir;
};

const age = (dir: string, ms: number): void => {
  const t = new Date(Date.now() - ms);
  const gitDir = join(main, ".git", "worktrees", dir.split("/").at(-1)!);
  for (const p of [dir, join(dir, ".git"), join(gitDir, "index"), join(gitDir, "HEAD")]) if (existsSync(p)) utimesSync(p, t, t);
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "kiwi-agent-trees-"));
  agents = join(root, "agents");
  main = join(root, "repo");
  mkdirSync(main, { recursive: true });
  mkdirSync(join(agents, "logs"), { recursive: true });
  git(main, "init", "-q");
  writeFileSync(join(main, ".gitignore"), "node_modules\n");
  writeFileSync(join(main, "a.txt"), "a\n");
  git(main, "add", ".");
  git(main, "commit", "-qm", "a");
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

test("finds agent and fork worktrees, not kiwi's own folders or plain folders", () => {
  const a = tree("ch", "quick-wren");
  const f = tree("forks", "calm-otter");
  mkdirSync(join(agents, "ch", "not-a-tree"), { recursive: true });
  mkdirSync(join(agents, "bin", "x"), { recursive: true });
  expect(agentWorktrees(agents).sort()).toEqual([a, f].sort());
  expect(underAgents(a, agents)).toBe(true);
  expect(underAgents(main, agents)).toBe(false);
  expect(underAgents(join(agents, "logs", "x"), agents)).toBe(false);
});

test("removing a clean worktree deletes its folder and its install but keeps the branch and its commits", () => {
  const dir = tree("ch", "quick-wren");
  writeFileSync(join(dir, "b.txt"), "b\n");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "b");
  mkdirSync(join(dir, "node_modules", "big"), { recursive: true });
  writeFileSync(join(dir, "node_modules", "big", "index.js"), "x");
  expect(removeWorktree(dir, agents)).toEqual({ removed: true });
  expect(existsSync(dir)).toBe(false);
  expect(git(main, "branch", "--list", "kiwi/quick-wren").trim()).toContain("kiwi/quick-wren");
  expect(git(main, "show", "kiwi/quick-wren:b.txt")).toBe("b\n");
  expect(git(main, "worktree", "list")).not.toContain("quick-wren");
});

test("a worktree with uncommitted or untracked work is kept", () => {
  const dir = tree("ch", "quick-wren");
  writeFileSync(join(dir, "notes.txt"), "draft\n");
  const r = removeWorktree(dir, agents);
  expect(r.removed).toBe(false);
  expect(existsSync(join(dir, "notes.txt"))).toBe(true);
});

test("never removes a folder outside ~/.kiwi/agents", () => {
  const outside = join(root, "elsewhere");
  git(main, "worktree", "add", "-q", "-b", "elsewhere", outside);
  expect(removeWorktree(outside, agents)).toEqual({ removed: false, why: "not an agent folder" });
  expect(existsSync(outside)).toBe(true);
});

test("the sweep removes idle worktrees no runner uses and leaves running, recent and dirty ones", () => {
  const ended = tree("ch", "ended-agent");
  const running = tree("ch", "quick-wren");
  const fresh = tree("ch", "just-spawned");
  const dirty = tree("forks", "dirty-fork");
  writeFileSync(join(dirty, "wip.txt"), "wip\n");
  for (const d of [ended, running, dirty]) age(d, SWEEP_IDLE_MS + 60_000);
  const runners = [{ alias: "ch", as: "quick-wren", dir: running, harness: "claude" as const, at: 0 }];
  const r = sweepWorktrees(Date.now(), agents, runners);
  expect(r.removed).toEqual([ended]);
  expect(r.kept.map((k) => k.dir)).toEqual([dirty]);
  expect(existsSync(ended)).toBe(false);
  for (const d of [running, fresh, dirty]) expect(existsSync(d)).toBe(true);
});

test("a kiwi home reached through a link: running agents' worktrees are kept, ended ones removed", () => {
  const linked = join(root, "linked-home");
  symlinkSync(root, linked);
  const viaLink = join(linked, "agents");
  const running = tree("ch", "quick-wren");
  const ended = tree("ch", "ended-agent");
  for (const d of [running, ended]) age(d, SWEEP_IDLE_MS + 60_000);
  // A runner notes its folder as its process's cwd: the real path, not the linked one.
  const runners = [{ alias: "ch", as: "quick-wren", dir: realpathSync(running), harness: "claude" as const, at: 0 }];
  const r = sweepWorktrees(Date.now(), viaLink, runners);
  expect(r.removed.map((d) => d.split("/").at(-1))).toEqual(["ended-agent"]);
  expect(existsSync(running)).toBe(true);
  expect(underAgents(realpathSync(running), viaLink)).toBe(true);
});
