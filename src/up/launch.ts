import { shellQuote } from "../hooks/self.ts";
import { runNow } from "../loop/tmux.ts";
import type { SeatAt, Startable } from "./plan.ts";

export type Opened = { kind: "opened"; place: string | null } | { kind: "failed"; why: string };

export interface Launcher {
  name: string;
  open: (at: SeatAt, argv: readonly string[], env?: Readonly<Record<string, string>>) => Opened;
}

const TMUX_SESSION = "kiwi";

export function tmuxLauncher(tmux: string, env: Record<string, string | undefined> = process.env, run: typeof runNow = runNow): Launcher {
  const inside = !!env.TMUX;
  return {
    name: "tmux",
    open: (at, argv, env = {}) => {
      const fresh = !inside && run([tmux, "has-session", "-t", `=${TMUX_SESSION}`]).status !== 0;
      const where = inside ? [] : fresh ? ["new-session", "-d", "-s", TMUX_SESSION] : ["new-window", "-d", "-t", `=${TMUX_SESSION}:`];
      const r = run([
        tmux,
        ...(inside ? ["new-window", "-d"] : where),
        "-P",
        "-F",
        "#{window_id}\t#{session_name}:#{window_index}",
        "-c",
        at.dir,
        "-n",
        at.as,
        ...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
        ...argv,
      ]);
      if (r.status !== 0) return { kind: "failed", why: r.stderr.trim() || `tmux exited with ${r.status ?? "a signal"}` };
      const [window, place] = r.stdout.trim().split("\t");
      if (window) run([tmux, "set-option", "-w", "-t", window, "remain-on-exit", "failed"]);
      return { kind: "opened", place: place || null };
    },
  };
}

export function seatArgv(kiwi: readonly string[], p: Startable, run: { bindSeconds?: number; answerSeconds?: number; report?: string; pane?: boolean } = {}): string[] {
  if (p.kind === "loop") return [...kiwi, "loop", "--harness", p.harness, "-c", p.alias, "--as", p.as];
  return [
    ...kiwi,
    "up",
    "--seat",
    p.as,
    "-c",
    p.alias,
    ...(run.bindSeconds !== undefined ? ["--bind-timeout", String(run.bindSeconds)] : []),
    ...(run.answerSeconds !== undefined ? ["--answer-wait", String(run.answerSeconds)] : []),
    ...(run.report ? ["--report", run.report] : []),
    ...(run.pane ? ["--pane"] : []),
  ];
}

const PLAIN_WORD = /^[\w@%+=:,./-]+$/;

export const word = (s: string): string => (PLAIN_WORD.test(s) ? s : shellQuote(s));

export function printedLine(p: Startable): string {
  const line = seatArgv(["kiwi"], p).map(word).join(" ");
  return p.kind === "restore" ? line : `cd ${word(p.dir)} && ${line}`;
}
