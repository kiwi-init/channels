import { execFile } from "node:child_process";

import { kiwiCli } from "../bundled-daemon.ts";
import { childEnv } from "../child-env.ts";
import { store } from "../store.ts";

export function kiwiWhy(err: { code?: string | number | undefined; killed?: boolean | undefined } | null, stderr: string, timeoutMs: number): string {
  if (stderr.trim() || !err) return stderr;
  if (err.killed) return `kiwi didn't answer within ${Math.round(timeoutMs / 1000)}s`;
  return typeof err.code === "string" ? `kiwi couldn't run (${err.code})` : "";
}

/** A command starts the daemon when none runs, so it's told the app's relay as spawnDaemon is. */
export function runKiwi(args: string[], timeoutMs = 15_000): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return kiwiCli().then(
    (bin) =>
      new Promise((resolve) => {
        execFile(bin, args, { timeout: timeoutMs, maxBuffer: 1024 * 1024, env: childEnv({ ...process.env, KIWI_RELAY: store.relayUrl }), windowsHide: true }, (err, stdout, stderr) => {
          const code = err && typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : err ? 1 : 0;
          resolve({ code, stdout: typeof stdout === "string" ? stdout : "", stderr: kiwiWhy(err, typeof stderr === "string" ? stderr : "", timeoutMs) });
        });
      }),
    (e: unknown) => ({ code: 1, stdout: "", stderr: e instanceof Error ? e.message : String(e) }),
  );
}
