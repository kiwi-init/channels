import { startAcp } from "./acp.ts";
import { startClaude } from "./claude.ts";
import { startCodex } from "./codex.ts";
import { bunSpawner } from "./process.ts";
import type { AgentSession, SessionSpec, Spawner } from "./session.ts";

export function startAgent(spec: SessionSpec, spawn: Spawner = bunSpawner): AgentSession {
  switch (spec.provider) {
    case "claude":
      return startClaude(spec, spawn);
    case "codex":
      return startCodex(spec, spawn);
    case "agy":
    case "opencode":
      return startAcp(spec.provider, spec, spawn);
  }
}
