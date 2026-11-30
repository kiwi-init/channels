import { findTmux } from "../own-tools.ts";
import { OwnTmux } from "./server.ts";

export interface Following {
  readonly tmux: OwnTmux | null;
  stop(): Promise<void>;
}

const why = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export function followOwnTmux(home: string, note: (line: string) => void, find: typeof findTmux = findTmux): Following {
  const bin = process.platform === "win32" ? null : find(home);
  if (!bin) return { tmux: null, stop: async () => {} };
  const tmux = new OwnTmux(home, bin.path);
  const off = tmux.on((e) => {
    const problem = e.type === "pane" ? tmux.vtProblem() : null;
    if (!problem) return;
    off();
    note(`own tmux: following its panes without their screens: ${problem}`);
  });
  const resumed = tmux.resume().catch((err: unknown) => note(`own tmux: couldn't attach to ${tmux.socket}: ${why(err)}`));
  return {
    tmux,
    stop: async () => {
      off();
      await resumed;
      await tmux.detach();
    },
  };
}
