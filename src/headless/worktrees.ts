// Agent worktrees: the git checkouts `kiwi spawn` and `kiwi fork` make under ~/.kiwi/agents.
//
// Each spawned agent gets its own worktree, and nothing used to delete it: a Mac with eleven
// ended agents kept eleven checkouts, each with its own dependency install, about 10 GB. This
// removes an agent's worktree when it ends, and the daemon sweeps the ones no running agent
// uses. `git worktree remove` keeps the agent's branch, so its commits stay in the repository;
// a worktree with uncommitted or untracked changes is left where it is.

import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { home } from "../config/paths.ts";
import { readRunners, type RunnerEntry } from "./registry.ts";

/** Folders under ~/.kiwi/agents that hold kiwi's own files, never an agent's checkout. */
const OWN = new Set(["bin", "logs", "starting"]);

/** How long a worktree must sit untouched before a sweep removes it: a new one is made before its runner is noted. */
export const SWEEP_IDLE_MS = 30 * 60_000;

export const agentsRoot = (): string => join(home(), "agents");

const git = (dir: string, ...args: string[]) => Bun.spawnSync(["git", "-C", dir, ...args], { stdout: "pipe", stderr: "pipe", stdin: "ignore" });

/** The worktree's own folder in the main repository's .git, when `dir` is a linked worktree; null for anything else. */
function worktreeGitDir(dir: string): string | null {
  const dotGit = join(dir, ".git");
  let text: string;
  try {
    if (!statSync(dotGit).isFile()) return null;
    text = readFileSync(dotGit, "utf8");
  } catch {
    // No .git file: not a linked worktree.
    return null;
  }
  const at = /^gitdir: (.+)$/m.exec(text)?.[1]?.trim();
  if (!at) return null;
  const gitDir = isAbsolute(at) ? at : resolve(dir, at);
  return existsSync(join(gitDir, "commondir")) ? gitDir : null;
}

/**
 * A path with every link followed, so a home reached through a link (macOS /var -> /private/var,
 * Silverblue /home -> /var/home) compares equal to the real path a process's cwd reports. A path
 * that doesn't exist (any more) is compared as written.
 */
function real(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    // Gone or unreadable: compare it as written.
    return resolve(p);
  }
}

/** Whether `dir` sits inside ~/.kiwi/agents, where kiwi made it. Nothing outside is ever removed. */
export function underAgents(dir: string, root = agentsRoot()): boolean {
  const rel = relative(real(root), real(dir));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel) && !OWN.has(rel.split(sep)[0]!);
}

/** Every agent worktree kiwi made: ~/.kiwi/agents/<channel>/<handle> and ~/.kiwi/agents/forks/<handle>. */
export function agentWorktrees(root = agentsRoot()): string[] {
  const found: string[] = [];
  const kids = (dir: string): string[] => {
    try {
      return readdirSync(dir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => join(dir, d.name));
    } catch {
      // A folder that can't be read holds nothing to sweep.
      return [];
    }
  };
  for (const group of kids(root)) {
    if (OWN.has(group.slice(root.length + 1))) continue;
    for (const dir of kids(group)) if (worktreeGitDir(dir)) found.push(dir);
  }
  return found;
}

/** The latest time anything touched the worktree: its folder, or its index and HEAD in the main repository. */
function lastTouched(dir: string, gitDir: string): number {
  let at = 0;
  for (const p of [dir, join(gitDir, "index"), join(gitDir, "HEAD"), join(dir, ".git")]) {
    try {
      at = Math.max(at, statSync(p).mtimeMs);
    } catch {
      // A missing file adds nothing.
    }
  }
  return at;
}

export type Removal = { removed: true } | { removed: false; why: string };

/** Remove one agent worktree with `git worktree remove`, unless it has work that isn't committed. */
export function removeWorktree(dir: string, root = agentsRoot()): Removal {
  if (!underAgents(dir, root)) return { removed: false, why: "not an agent folder" };
  if (!worktreeGitDir(dir)) return { removed: false, why: "not a git worktree" };
  const status = git(dir, "status", "--porcelain");
  if (status.exitCode !== 0) return { removed: false, why: "git can't read it" };
  const dirty = status.stdout.toString().trim();
  if (dirty) return { removed: false, why: `${dirty.split("\n").length} uncommitted or untracked ${dirty.includes("\n") ? "files" : "file"}` };
  // Run from the main repository, never from inside the worktree: Windows can't delete a folder that
  // is a process's working directory, and `git -C <worktree> worktree remove` made git's own cwd that folder.
  const gitDir = worktreeGitDir(dir)!;
  const common = resolve(gitDir, readFileSync(join(gitDir, "commondir"), "utf8").trim());
  const gone = Bun.spawnSync(["git", `--git-dir=${common}`, "worktree", "remove", dir], { cwd: dirname(common), stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  if (gone.exitCode !== 0)
    return {
      removed: false,
      why:
        gone.stderr
          .toString()
          .trim()
          .replace(/^fatal: /, "") || "git worktree remove failed",
    };
  return { removed: true };
}

export interface Swept {
  removed: string[];
  kept: { dir: string; why: string }[];
}

/** Remove every agent worktree that no runner uses and that nobody touched for SWEEP_IDLE_MS. */
export function sweepWorktrees(now = Date.now(), root = agentsRoot(), runners: RunnerEntry[] = readRunners()): Swept {
  const live = runners.map((e) => real(e.dir));
  const out: Swept = { removed: [], kept: [] };
  for (const dir of agentWorktrees(root)) {
    const at = real(dir);
    if (live.some((d) => d === at || d.startsWith(at + sep))) continue;
    const gitDir = worktreeGitDir(dir)!;
    if (now - lastTouched(dir, gitDir) < SWEEP_IDLE_MS) continue;
    const r = removeWorktree(dir, root);
    if (r.removed) out.removed.push(dir);
    else out.kept.push({ dir, why: r.why });
  }
  return out;
}
