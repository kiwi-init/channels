import { spawnSync } from "node:child_process";
import { ownTmuxRuns } from "../src/own-tmux/server.ts";

export function ownTmuxBin(): string | null {
  const bin = process.env.KIWI_TEST_TMUX || Bun.which("tmux");
  if (!bin) return null;
  const r = spawnSync(bin, ["-V"], { encoding: "utf8" });
  return r.status === 0 && ownTmuxRuns(r.stdout) ? bin : null;
}
