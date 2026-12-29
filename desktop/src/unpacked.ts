import fs from "node:fs";
import path from "node:path";

import { ownAppImage } from "./update-asset.ts";

export interface RunningProcess {
  pid: number;
  parent: number;
  exe: string | null;
  args: string;
}

const realOr = (p: string): string => {
  try {
    return fs.realpathSync(p);
  } catch {
    // A path that can't be resolved is compared as given.
    return p;
  }
};

export function unpackedCopy(env: NodeJS.ProcessEnv, exe: string): string | null {
  const given = env["APPDIR"];
  if (!given) return null;
  const dir = realOr(given);
  return /^appimage_extracted_[0-9a-f]{32}$/.test(path.basename(dir)) && ownAppImage(env["APPIMAGE"], dir, realOr(exe)) ? dir : null;
}

const errorCode = (e: unknown): string | undefined => (e instanceof Error && "code" in e && typeof e.code === "string" ? e.code : undefined);

function runningAt(proc: string, pid: number): RunningProcess | null {
  const at = path.join(proc, String(pid));
  try {
    const stat = fs.readFileSync(path.join(at, "stat"), "utf8");
    const parent = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    const args = fs.readFileSync(path.join(at, "cmdline"), "utf8");
    let exe: string | null = null;
    try {
      exe = fs.readlinkSync(path.join(at, "exe"));
    } catch {
      // Another person's process and a sandboxed one hide their program; their arguments still name it.
    }
    return { pid, parent, exe, args };
  } catch (e) {
    // A process that ended while it was read uses nothing; one that can't be read could use anything.
    if (errorCode(e) === "ENOENT" || errorCode(e) === "ESRCH") return null;
    throw e;
  }
}

export function runningProcesses(proc = "/proc"): RunningProcess[] | null {
  try {
    if (!fs.existsSync(path.join(proc, "1"))) return null;
    return fs
      .readdirSync(proc)
      .filter((name) => /^\d+$/.test(name))
      .flatMap((name) => runningAt(proc, Number(name)) ?? []);
  } catch {
    // Without the whole list nobody can say that the copy is unused.
    return null;
  }
}

export function usedByOthers(dir: string, image: string, me: { pid: number; exe: string }, all: readonly RunningProcess[]): boolean {
  const parents = new Map(all.map((p) => [p.pid, p.parent]));
  const descends = (pid: number, from: number): boolean => {
    const seen = new Set<number>();
    for (let at: number | undefined = pid; at && !seen.has(at); at = parents.get(at)) {
      if (at === from) return true;
      seen.add(at);
    }
    return false;
  };
  return all.some((p) => {
    if (p.pid === me.pid) return false;
    const inside = p.exe === null ? p.args.includes(`/${path.basename(dir)}/`) : p.exe.startsWith(`${dir}/`);
    if (inside) return !((p.exe === null || p.exe === me.exe) && descends(p.pid, me.pid));
    return p.exe === image && !descends(me.pid, p.pid);
  });
}

export function dropUnpackedCopy(env: NodeJS.ProcessEnv, exe: string, pid = process.pid, all: () => RunningProcess[] | null = runningProcesses): void {
  const dir = unpackedCopy(env, exe);
  const image = env["APPIMAGE"];
  if (!dir || !image || env["NO_CLEANUP"] !== undefined) return;
  const running = all();
  if (!running || usedByOthers(dir, image, { pid, exe: realOr(exe) }, running)) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // What can't be deleted stays in the temp folder, and the next start writes over it.
  }
}

const UNPACKED_START = ["APPIMAGE_EXTRACT_AND_RUN", "NO_CLEANUP"] as const;

export function unpackedStart(env: NodeJS.ProcessEnv, exe: string): NodeJS.ProcessEnv {
  const kept = Object.fromEntries(UNPACKED_START.flatMap((name) => (env[name] === undefined ? [] : [[name, env[name]]])));
  return unpackedCopy(env, exe) ? { ...kept, APPIMAGE_EXTRACT_AND_RUN: "1" } : kept;
}
