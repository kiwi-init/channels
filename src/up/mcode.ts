import { abandonReserved, bindReserved, newSeatToken, reserveSeat } from "../hold.ts";
import { tmuxNow } from "../loop/tmux.ts";
import { mcodePaneTitle, mcodeSessionOf, savedMcodeSession } from "../mcode.ts";
import { processStart } from "../pid.ts";
import { truePlace } from "../tmux-pane.ts";
import { sessionLiveness } from "./liveness.ts";
import type { SeatPlan } from "./plan.ts";
import type { Restored } from "./restore.ts";

type McodePlan = Extract<SeatPlan, { kind: "restore"; harness: "mcode" }>;

export async function restoreMcode(plan: McodePlan, bin: string, timeout: number, aborted: () => boolean): Promise<Restored> {
  const { alias, as, dir, session } = plan;
  const { tmux } = truePlace(process.env);
  if (!tmux) return { kind: "failed", why: "MiniMax Code needs its own tmux pane for Kiwi to wake it" };
  const saved = savedMcodeSession(session);
  if (!saved) return { kind: "failed", why: "MiniMax Code's saved session couldn't be read" };
  const token = newSeatToken();
  const held = reserveSeat(alias, as, token, sessionLiveness);
  if (held.kind === "running" || held.kind === "starting") return { kind: "running", why: "its session is running or starting" };
  if (held.kind !== "held") return { kind: "failed", why: held.kind === "unknown" ? held.why : "its local seat is gone" };
  const place = tmux.where?.address ?? tmux.pane;
  const title = () => tmuxNow(tmux.socket, ["display-message", "-p", "-t", tmux.pane, "#{pane_title}"])?.trim();
  const priorTitle = title();
  const expected = mcodePaneTitle(session, saved);
  try {
    if (!held.prior.some((p) => p.dir === dir && p.record.mcode?.id === session.id && p.record.mcode.dataDir === session.dataDir))
      return { kind: "failed", why: "its saved session changed while it was starting", place };
    const child = Bun.spawn([bin, "--session", session.id], { cwd: dir, env: { ...process.env, MINIMAX_DATA_DIR: session.dataDir }, stdin: "inherit", stdout: "inherit", stderr: "inherit" });
    let bound = false;
    try {
      const deadline = Date.now() + timeout;
      while (child.exitCode === null && !aborted() && Date.now() < deadline) {
        const shown = title();
        const opened = mcodeSessionOf(child.pid);
        const exact = opened ? opened.id === session.id && opened.dataDir === session.dataDir : shown !== priorTitle && shown === expected;
        if (exact && processStart(child.pid)) {
          const boundSeat = bindReserved(alias, as, token, { harness: "mcode", session: `mcode-pid-${child.pid}`, pid: child.pid, mcode: session, tmux });
          if (boundSeat.kind !== "changed") return { kind: "failed", why: "its reservation was gone before MiniMax Code could take the seat", place };
          bound = true;
          return { kind: "restored", session: session.id, resumed: true, dir, missing: [], place, exited: child.exited };
        }
        await Bun.sleep(250);
      }
      return { kind: "failed", why: child.exitCode === null ? "MiniMax Code didn't show the saved session in its pane" : "MiniMax Code exited before resuming its session", place };
    } finally {
      if (!bound && child.exitCode === null) child.kill();
    }
  } catch (err) {
    return { kind: "failed", why: err instanceof Error ? err.message : String(err), place };
  } finally {
    abandonReserved(alias, as, token);
  }
}
