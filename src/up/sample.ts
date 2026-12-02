import { loadConfig, type Config } from "../config.ts";
import { bootId } from "../pid.ts";
import { sessionLiveness } from "./liveness.ts";
import { planUp } from "./plan.ts";
import { noteRunning, type RunningSeat } from "./running.ts";

export function goneWhy(cfg: Config, s: RunningSeat): string {
  const records = Object.values(cfg.bindings ?? {})
    .flatMap((v) => (Array.isArray(v) ? v : [v]))
    .filter((b) => b.alias === s.alias && b.as === s.as);
  if (!records.length) return "its seat is no longer on this computer";
  return records.some((b) => b.session || b.pid) ? "its session's process ended" : "its seat no longer names a session (it was released)";
}

export function sampleRunning(dir: string, now = Date.now()): void {
  try {
    const boot = bootId();
    if (boot === null) return;
    const cfg = loadConfig();
    const alive = planUp(cfg, (b) => sessionLiveness(b)).flatMap((p) => (p.kind === "running" ? [{ alias: p.alias, as: p.as }] : []));
    noteRunning(dir, boot, alive, now, (s) => goneWhy(cfg, s));
  } catch {
    // A sample that can't be read or written is skipped: the next tick tries again, and the daemon must not stop over it.
  }
}
