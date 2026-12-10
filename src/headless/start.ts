import { isAcpHarness } from "@kiwi/core/spawn-harnesses.ts";
import { startAcp } from "./acp.ts";
import { startClaude } from "./claude.ts";
import { startCodex } from "./codex.ts";
import { startPi } from "./pi.ts";
import { bunSpawner } from "./process.ts";
import type { AgentProcess, AgentSession, SessionSpec, Spawner } from "./session.ts";

export interface StartedAgent extends AgentSession {
  lastActivity(): number;
}

function tapped(spawn: Spawner, seen: () => void): Spawner {
  return (argv, cwd, env) => {
    const p = spawn(argv, cwd, env);
    const lines = p.lines;
    const proc: AgentProcess = {
      write: (line) => p.write(line),
      closeInput: () => p.closeInput(),
      lines: (async function* () {
        for await (const line of lines) {
          seen();
          yield line;
        }
      })(),
      exited: p.exited,
      stderrTail: () => p.stderrTail(),
      kill: (signal) => p.kill(signal),
    };
    return proc;
  };
}

function open(spec: SessionSpec, spawn: Spawner): AgentSession {
  if (spec.provider === "claude") return startClaude(spec, spawn);
  if (spec.provider === "codex") return startCodex(spec, spawn);
  if (spec.provider === "pi") return startPi(spec, spawn);
  if (isAcpHarness(spec.provider)) return startAcp(spec.provider, spec, spawn);
  throw new Error(`no headless session for ${spec.provider}`);
}

export function startAgent(spec: SessionSpec, spawn: Spawner = bunSpawner): StartedAgent {
  let at = Date.now();
  const session = open(
    spec,
    tapped(spawn, () => (at = Date.now())),
  );
  return Object.assign(session, { lastActivity: () => at });
}
