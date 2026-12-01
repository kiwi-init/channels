import { procArgs, procEnvNames } from "../ancestry.ts";
import type { LaunchRecord } from "../config/file.ts";
import { upLaunch } from "../hold.ts";
import { recordLaunch } from "./launch-record.ts";

export interface LaunchProbe {
  args: (pid: number) => readonly string[] | null;
  envNames: (pid: number) => string[] | null;
}

const PROC: LaunchProbe = { args: procArgs, envNames: procEnvNames };

export function claudeLaunch(env: Record<string, string | undefined> = process.env, probe: LaunchProbe = PROC): LaunchRecord | null {
  if (upLaunch(env)) return null;
  const pid = Number(env.CLAUDE_PID);
  if (!Number.isInteger(pid) || pid <= 1) return null;
  const argv = probe.args(pid);
  if (!argv) return null;
  return recordLaunch(argv, probe.envNames(pid) ?? Object.keys(env));
}
