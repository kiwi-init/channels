import fs from "node:fs";
import path from "node:path";

import { ownAppImage } from "./update-asset.ts";

const WHOLE_MACHINE = "pid:[4026531836]";
const LOOK_MS = 200;
const AT_ONCE = 64;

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

export interface Copy {
  dir: string;
  image: string;
  exe: string;
  pid: number;
}

const ended = (e: unknown): boolean => e instanceof Error && "code" in e && (e.code === "ENOENT" || e.code === "ESRCH");

function programOf(at: string): string | null {
  try {
    return fs.readlinkSync(path.join(at, "exe"));
  } catch {
    // Another person's process and a sandboxed one hide their program; their arguments still name it.
    return null;
  }
}

async function parentOf(proc: string, pid: number): Promise<number> {
  const stat = await fs.promises.readFile(path.join(proc, String(pid), "stat"), "utf8");
  return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
}

async function descends(proc: string, pid: number, from: number): Promise<boolean> {
  const seen = new Set([pid]);
  let at = await parentOf(proc, pid);
  while (at > 0 && !seen.has(at)) {
    if (at === from) return true;
    seen.add(at);
    at = await parentOf(proc, at).catch(() => 0);
  }
  return false;
}

const REPLACED = / \(deleted\)$/;

const electronChild = (args: string, exe: string): boolean => args.startsWith(exe) && /^[\0 ](?:.*[\0 ])?--type=/s.test(args.slice(exe.length));

async function uses(proc: string, pid: number, copy: Copy): Promise<boolean> {
  try {
    const at = path.join(proc, String(pid));
    const args = (): Promise<string> => fs.promises.readFile(path.join(at, "cmdline"), "utf8");
    const exe = programOf(at);
    const said = exe === null ? await args() : exe;
    if (said.includes(`/${path.basename(copy.dir)}/`)) {
      const line = exe === null ? said : exe === copy.exe ? await args() : "";
      const ownChild = electronChild(line, copy.exe) && (await descends(proc, pid, copy.pid));
      return !ownChild;
    }
    const image = path.basename(copy.image);
    const starting = exe === null ? said.includes(image) : path.basename(exe.replace(REPLACED, "")) === image;
    return starting && !(await descends(proc, copy.pid, pid));
  } catch (e) {
    // A process that ended while it was read uses nothing; one that can't be read could use anything.
    return !ended(e);
  }
}

export async function usedByOthers(copy: Copy, proc = "/proc", stop?: AbortSignal): Promise<boolean> {
  try {
    if ((await fs.promises.readlink(path.join(proc, "self", "ns", "pid"))) !== WHOLE_MACHINE) return true;
    await fs.promises.access(path.join(proc, "1"));
    const pids = (await fs.promises.readdir(proc)).filter((name) => /^\d+$/.test(name) && Number(name) !== copy.pid);
    for (let i = 0; i < pids.length; i += AT_ONCE) {
      if (stop?.aborted) return true;
      const found = await Promise.all(pids.slice(i, i + AT_ONCE).map((name) => uses(proc, Number(name), copy)));
      if (found.includes(true)) return true;
    }
    return false;
  } catch {
    // Without the whole list nobody can say that the copy is unused.
    return true;
  }
}

export async function unusedCopy(
  env: NodeJS.ProcessEnv,
  exe: string,
  pid = process.pid,
  used: (copy: Copy, stop: AbortSignal) => Promise<boolean> = (copy, stop) => usedByOthers(copy, "/proc", stop),
): Promise<string | null> {
  const dir = unpackedCopy(env, exe);
  const image = env["APPIMAGE"];
  if (!dir || !image || env["NO_CLEANUP"] !== undefined) return null;
  const stop = AbortSignal.timeout(LOOK_MS);
  const late = new Promise<true>((resolve) => stop.addEventListener("abort", () => resolve(true), { once: true }));
  return (await Promise.race([used({ dir, image, exe: realOr(exe), pid }, stop), late])) ? null : dir;
}

export function dropCopy(dir: string | null): void {
  if (!dir) return;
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
