import { descendantsOf } from "./loop/kimi.ts";
import { processes } from "./loop/tmux.ts";
import { pidAlive } from "./pid.ts";

const STOP_GRACE_MS = 5_000;

export async function stopTree(pid: number, graceMs = STOP_GRACE_MS): Promise<void> {
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error(`refusing to stop process ${pid}: it isn't one agent's`);
  const tree = [pid, ...descendantsOf(pid, processes()).map((p) => p.pid)];
  const signal = (sig: NodeJS.Signals) => {
    for (const p of tree) {
      try {
        process.kill(p, sig);
      } catch {
        // Gone already (ESRCH), or not ours to signal: nothing left to stop there.
      }
    }
  };
  signal("SIGTERM");
  const late = Date.now() + graceMs;
  while (tree.some(pidAlive) && Date.now() < late) await Bun.sleep(100);
  signal("SIGKILL");
}
