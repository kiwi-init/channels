import { dlopen, FFIType } from "bun:ffi";

const { u32, i32, u64, ptr } = FFIType;

const symbols = {
  OpenProcess: { args: [u32, i32, u32], returns: u64 },
  GetProcessTimes: { args: [u64, ptr, ptr, ptr, ptr], returns: i32 },
  GetExitCodeProcess: { args: [u64, ptr], returns: i32 },
  CloseHandle: { args: [u64], returns: i32 },
  GetTickCount64: { args: [], returns: u64 },
} as const;

type Kernel32 = ReturnType<typeof dlopen<typeof symbols>>["symbols"];

const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const STILL_ACTIVE = 259;
const UNIX_EPOCH_IN_FILETIME = 116444736000000000n;

let kernel: Kernel32 | null | undefined;

function kernel32(): Kernel32 | null {
  if (kernel !== undefined) return kernel;
  try {
    kernel = process.platform === "win32" ? dlopen("kernel32.dll", symbols).symbols : null;
  } catch {
    // No kernel32 to load (no FFI in this runtime): Windows process times stay unknown.
    kernel = null;
  }
  return kernel;
}

export function windowsProcessCreated(pid: number): number | null {
  const k = kernel32();
  if (!k || !Number.isInteger(pid) || pid <= 0) return null;
  const handle = k.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
  if (BigInt(handle) === 0n) return null;
  try {
    const code = new Uint32Array(1);
    if (!k.GetExitCodeProcess(handle, code) || code[0] !== STILL_ACTIVE) return null;
    const created = new BigUint64Array(1);
    if (!k.GetProcessTimes(handle, created, new BigUint64Array(1), new BigUint64Array(1), new BigUint64Array(1))) return null;
    if (created[0]! <= UNIX_EPOCH_IN_FILETIME) return null;
    return Number((created[0]! - UNIX_EPOCH_IN_FILETIME) / 10_000n);
  } finally {
    k.CloseHandle(handle);
  }
}

export function windowsBootTime(now: number = Date.now()): number | null {
  const k = kernel32();
  if (!k) return null;
  const up = Number(k.GetTickCount64());
  return Number.isFinite(up) && up > 0 ? now - up : null;
}
