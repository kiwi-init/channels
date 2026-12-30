import { dlopen, FFIType, ptr, type Pointer } from "bun:ffi";
import { existsSync, readFileSync } from "node:fs";

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: it exists, it's just not ours to signal.
    return err instanceof Error && "code" in err && err.code === "EPERM";
  }
}

export function zombie(pid: number): boolean {
  if (process.platform === "win32") return false;
  try {
    if (!existsSync("/proc/self/stat"))
      return Bun.spawnSync(["ps", "-o", "state=", "-p", String(pid)], { stdout: "pipe", stderr: "ignore" })
        .stdout.toString()
        .trim()
        .startsWith("Z");
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z");
  } catch {
    // No such process, or no ps to ask: nothing says it ended without being cleared away.
    return false;
  }
}

function linuxStart(pid: number): string | null {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  const ticks = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  return ticks && boot ? `${boot}:${ticks}` : null;
}

function psStart(pid: number): string | null {
  const r = Bun.spawnSync(["ps", "-o", "lstart=", "-p", String(pid)], { env: { ...process.env, LC_ALL: "C", TZ: "UTC0" }, stdout: "pipe", stderr: "ignore" });
  const started = r.stdout.toString().trim();
  return r.exitCode === 0 && started ? started : null;
}

function linuxBoot(): number | null {
  const line = readFileSync("/proc/stat", "utf8")
    .split("\n")
    .find((l) => l.startsWith("btime "));
  const seconds = Number(line?.slice(6));
  return Number.isInteger(seconds) && seconds > 0 ? seconds * 1000 : null;
}

function macBoot(): number | null {
  const r = Bun.spawnSync(["sysctl", "-n", "kern.boottime"], { stdout: "pipe", stderr: "ignore" });
  const seconds = Number(/\bsec = (\d+)/.exec(r.stdout.toString())?.[1]);
  return r.exitCode === 0 && Number.isInteger(seconds) && seconds > 0 ? seconds * 1000 : null;
}

export function bootTime(platform: NodeJS.Platform = process.platform): number | null {
  try {
    return platform === "linux" ? linuxBoot() : platform === "darwin" ? macBoot() : null;
  } catch {
    // No /proc/stat or no sysctl to ask: when this computer started is unknown.
    return null;
  }
}

export function bootId(platform: NodeJS.Platform = process.platform): string | null {
  if (platform !== "linux") {
    const at = bootTime(platform);
    return at === null ? null : `boot-${at}`;
  }
  try {
    return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || null;
  } catch {
    // No boot_id to read: this boot can't be told from another.
    return null;
  }
}

type Kernel32 = {
  OpenProcess: (access: number, inherit: number, pid: number) => Pointer | null;
  GetProcessTimes: (h: Pointer, created: Pointer, exited: Pointer, kernel: Pointer, user: Pointer) => number;
  CloseHandle: (h: Pointer) => number;
};

let kernel32: Kernel32 | null = null;

const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;

/** Windows has no ps: the process's creation time, straight from kernel32, tells a reused pid from its first owner. */
function winStart(pid: number): string | null {
  kernel32 ??= dlopen("kernel32.dll", {
    OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.ptr },
    GetProcessTimes: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 },
  }).symbols as unknown as Kernel32;
  const h = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
  if (!h) return null;
  try {
    const times = new BigUint64Array(4);
    const at = (i: number) => ptr(times, i * 8);
    return kernel32.GetProcessTimes(h, at(0), at(1), at(2), at(3)) && times[0] ? `win:${times[0]}` : null;
  } finally {
    kernel32.CloseHandle(h);
  }
}

export function processStart(pid: number): string | null {
  try {
    if (process.platform === "win32") return winStart(pid);
    return existsSync("/proc/self/stat") ? linuxStart(pid) : psStart(pid);
  } catch {
    // No such process, no /proc entry or no ps to ask: its start is unknown.
    return null;
  }
}
