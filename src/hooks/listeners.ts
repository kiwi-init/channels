import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { home } from "../config.ts";
import type { DaemonListener, ListenerHolder } from "../daemon/protocol.ts";
import { processStart } from "../pid.ts";
import { daemonListeners, ensureDaemon, holdListener, type HeldListener } from "../daemon/rpc.ts";
import { bindDirectory as bindSeat, bindingFor as seatFor, here, seatsFor as heldSeats, type Binding, type Listener, type SeatOptions } from "../seats.ts";

export function bindingFor(dir: string, opts: Omit<SeatOptions, "listeners"> = {}): Binding | null {
  return seatFor(dir, { ...opts, listeners: liveListeners });
}

export function seatsFor(dir: string, opts: Omit<SeatOptions, "listeners"> = {}): Binding[] {
  return heldSeats(dir, { ...opts, listeners: liveListeners });
}

export function bindDirectory(dir: string, b: Binding, opened?: number): boolean {
  return bindSeat(dir, b, opened);
}

function listenerDir(): string {
  return join(home(), "listeners");
}

let fromDaemon: DaemonListener[] = [];
let signalsSet = false;

function heldFor(alias: string, as: string, kind: DaemonListener["kind"], session: string | null, marks: boolean | null = null): Omit<DaemonListener, "at"> {
  const who = here();
  const started = processStart(process.pid);
  const proc = started ? { pid: process.pid, started } : null;
  return { channel: alias, agent: as, kind, cwd: process.cwd(), harness: who.harness ?? null, session, pid: who.pid ?? null, proc, marks };
}

export async function refreshListeners(): Promise<void> {
  fromDaemon = await daemonListeners().catch(() => []);
}

export async function holdListening(alias: string, as: string, marks: boolean): Promise<HeldListener> {
  const held = await holdListener(heldFor(alias, as, "listen", here().session ?? null, marks));
  if (!signalsSet) {
    signalsSet = true;
    for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(sig, () => process.exit(0));
  }
  return held;
}

function legacySlotHolder(alias: string, as: string, session: string): ListenerHolder | null {
  const file = join(home(), "listen-hooks", `${encodeURIComponent(alias)}.${encodeURIComponent(as)}.${encodeURIComponent(session)}`);
  try {
    const pid = Number(readFileSync(file, "utf8"));
    if (pid > 0 && alive(pid)) {
      const started = processStart(pid);
      return { session, pid: null, harness: null, proc: started ? { pid, started } : null };
    }
    rmSync(file, { force: true });
  } catch {
    // No legacy slot file (the usual case), or one that can't be read: not held.
  }
  return null;
}

export type ListenSlot = { kind: "held"; slot: HeldListener } | { kind: "taken"; holder: ListenerHolder | null } | { kind: "unreachable" };

// One hook process starts (or replaces) the daemon at most once: a daemon that won't come up
// isn't started again on every retry, each start stopping the one before.
let daemonTried = false;

export async function takeListenSlot(alias: string, as: string, session: string): Promise<ListenSlot> {
  const legacy = legacySlotHolder(alias, as, session);
  if (legacy) return { kind: "taken", holder: legacy };
  const entry = heldFor(alias, as, "hook", session);
  let slot = await holdListener(entry);
  if (slot.held === null) {
    slot.close();
    if (!daemonTried) {
      daemonTried = true;
      await ensureDaemon().catch(() => null);
    }
    slot = await holdListener(entry);
  }
  if (slot.held) return { kind: "held", slot };
  slot.close();
  return slot.held === null ? { kind: "unreachable" } : { kind: "taken", holder: slot.holder };
}

function liveRecords(): { name: string; rec: Record<string, unknown> }[] {
  const dir = listenerDir();
  if (!existsSync(dir)) return [];
  const out: { name: string; rec: Record<string, unknown> }[] = [];
  for (const f of readdirSync(dir)) {
    const pid = Number(f.slice(f.lastIndexOf(".") + 1));
    try {
      process.kill(pid, 0);
    } catch {
      rmSync(join(dir, f), { force: true });
      continue;
    }
    let rec: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(readFileSync(join(dir, f), "utf8")) as unknown;
      if (parsed && typeof parsed === "object") rec = parsed as Record<string, unknown>;
    } catch {
      // Gone since the readdir, or torn mid-write: an empty record, as for one from before 0.10.3.
    }
    out.push({ name: f, rec });
  }
  return out;
}

export function liveListeners(): Listener[] {
  const out: Listener[] = fromDaemon
    .filter((l) => l.kind === "listen")
    .map((l) => ({
      alias: l.channel,
      as: l.agent,
      ...(l.cwd ? { cwd: l.cwd } : {}),
      ...(l.harness ? { harness: l.harness as Listener["harness"] } : {}),
      ...(l.session ? { session: l.session } : {}),
      ...(l.pid ? { pid: l.pid } : {}),
    }));
  for (const { name, rec } of liveRecords()) {
    const parts = name.split(".");
    const alias = typeof rec.alias === "string" ? rec.alias : parts.length === 3 ? decodeURIComponent(parts[0]!) : null;
    const as = typeof rec.as === "string" ? rec.as : parts.length === 3 ? decodeURIComponent(parts[1]!) : null;
    if (alias === null || as === null) continue;
    out.push({
      alias,
      as,
      ...(typeof rec.cwd === "string" ? { cwd: rec.cwd } : {}),
      ...(typeof rec.harness === "string" ? { harness: rec.harness as Listener["harness"] } : {}),
      ...(typeof rec.session === "string" ? { session: rec.session } : {}),
      ...(Number.isInteger(rec.pid) ? { pid: rec.pid as number } : {}),
    });
  }
  return out;
}

export function isListening(alias: string, as: string): boolean {
  return liveListeners().some((l) => l.alias === alias && l.as === as);
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}
