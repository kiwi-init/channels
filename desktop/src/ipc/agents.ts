import { agentControl, agentNew, ownAgents } from "../agents.ts";
import type { Serves } from "../calls.ts";
import type { Host } from "../host.ts";
import { store } from "../store.ts";

export function agentsCalls(host: Host): Serves<"agentNew" | "agents" | "agentStop" | "agentRestart" | "chooseFolder"> {
  return {
    agentNew: (req) => agentNew(req, store.relayUrl),
    agents: () => ownAgents().catch(() => []),
    agentStop: (pane) => agentControl("agent-stop", pane),
    agentRestart: (pane) => agentControl("agent-restart", pane),
    chooseFolder: () => host.pickFolder(),
  };
}
