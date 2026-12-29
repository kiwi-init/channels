import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export interface Proc {
  pid: number;
  ppid: number;
  pgid: number;
  stat: string;
  cmd: string;
}

export type Look = { kind: "frozen"; probe: Proc | null } | { kind: "missed"; ms: number } | { kind: "never"; ms: number };

const later = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function processes(): Proc[] {
  return spawnSync("ps", ["-axo", "pid=,ppid=,pgid=,stat=,command=", "-www"], { encoding: "utf8" })
    .stdout.split("\n")
    .flatMap((line) => {
      const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
      return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), stat: m[4]!, cmd: m[5]! }] : [];
    });
}

export const ending = (p: Proc): boolean => p.stat.startsWith("Z") || p.stat.includes("E");
export const probing = (p: Proc): boolean => p.cmd.includes("/kiwi.js --version");

function names(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    // Not made yet, or gone since it was listed: nothing in it either way.
    return [];
  }
}

function filesUnder(dir: string, wanted: (name: string) => boolean, depth = 0): string[] {
  if (depth > 8) return [];
  return names(dir).flatMap((name) => {
    const p = join(dir, name);
    const s = statSync(p, { throwIfNoEntry: false });
    if (s?.isDirectory()) return filesUnder(p, wanted, depth + 1);
    return s && wanted(name) ? [p] : [];
  });
}

export function halfMade(home: string): string[] {
  return filesUnder(home, (name) => /(^|\.)new-\d+-/.test(name)).map((p) => {
    const size = statSync(p, { throwIfNoEntry: false })?.size ?? 0;
    return `${p.slice(home.length + 1)} (${(size / 1024 ** 2).toFixed(0)} MB)`;
  });
}

export function mainLog(home: string): string {
  const file = filesUnder(home, (name) => name === "main.log")[0];
  return file ? readFileSync(file, "utf8").trimEnd().split("\n").slice(-20).join("\n") : "(the app wrote none)";
}

function unpacking(home: string): boolean {
  const versions = join(home, ".kiwi", "versions");
  return names(versions).some((version) => names(join(versions, version)).some((name) => name.includes(".new-")));
}

const installed = (home: string): boolean => existsSync(join(home, ".kiwi", "bin", "kiwi"));

function send(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch (e) {
    // ESRCH: it is gone already, which the looks that follow report.
    if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e;
  }
}

export async function freezeInstall(group: number, home: string, ms: number, withProbe: boolean): Promise<Look> {
  const began = Date.now();
  while (Date.now() - began < ms) {
    if (!unpacking(home)) {
      if (installed(home)) return { kind: "missed", ms: Date.now() - began };
      await later(1);
      continue;
    }
    send(-group, "SIGSTOP");
    const probe = processes().find((p) => p.pgid === group && !ending(p) && probing(p)) ?? null;
    if (unpacking(home) && (probe || !withProbe)) return { kind: "frozen", probe };
    send(-group, "SIGCONT");
    await later(2);
  }
  return { kind: "never", ms: Date.now() - began };
}

export function quitFrozen(group: number, probe: Proc | null): void {
  send(-group, "SIGTERM");
  for (const p of processes()) if (p.pgid === group && p.pid !== probe?.pid) send(p.pid, "SIGCONT");
}

export function whyNot(look: Exclude<Look, { kind: "frozen" }>, home: string): string {
  const at = `${(look.ms / 1000).toFixed(1)}s`;
  const what =
    look.kind === "missed" ? `the CLI was in place after ${at}, but this check never saw it being installed` : `no CLI was in place after ${at}, and this check never saw one being installed`;
  return `${what}. The end of main.log:\n${mainLog(home)}`;
}
