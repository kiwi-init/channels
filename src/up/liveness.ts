import type { SeatRecord } from "../config.ts";
import type { Liveness } from "../hold.ts";
import { bootTime, pidAlive, processStart } from "../pid.ts";
import { windowsProcessCreated } from "../windows-process.ts";

export interface Probe {
  platform: NodeJS.Platform;
  alive: (pid: number) => boolean;
  start: (pid: number) => string | null;
  boot: () => number | null;
  created: (pid: number) => number | null;
}

const HOST_PROBE: Probe = { platform: process.platform, alive: pidAlive, start: processStart, boot: () => bootTime(), created: windowsProcessCreated };

const ALIVE: Liveness = { kind: "alive" };
const DEAD: Liveness = { kind: "dead" };

export function sessionLiveness(b: SeatRecord, probe: Probe = HOST_PROBE): Liveness {
  const windows = probe.platform === "win32";
  if (!windows && probe.platform !== "linux" && probe.platform !== "darwin") return { kind: "unknown", why: `kiwi up can't tell whether a session still runs on ${probe.platform}` };
  if (!b.session && !b.pid) return DEAD;
  if (b.pid && b.started) return probe.start(b.pid) === b.started ? ALIVE : DEAD;
  const boot = probe.boot();
  if (boot === null) return { kind: "unknown", why: "this computer didn't say when it started, so a session from before a restart can't be told apart" };
  if ((b.seen ?? b.at ?? 0) < boot) return DEAD;
  if (b.pid && windows) return windowsLiveness(b.pid, Math.max(b.at ?? 0, b.seen ?? 0), probe);
  if (b.pid) return probe.alive(b.pid) ? ALIVE : DEAD;
  return { kind: "unknown", why: "its session records no process to check" };
}

function windowsLiveness(pid: number, bound: number, probe: Probe): Liveness {
  if (!probe.alive(pid)) return DEAD;
  const created = probe.created(pid);
  if (created === null) return { kind: "unknown", why: `Windows didn't say when process ${pid} started, so it can't be told from a later process with the same number` };
  return created <= bound ? ALIVE : DEAD;
}
