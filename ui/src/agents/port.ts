import type { KiwiBridge } from "../../../desktop/src/bridge.ts"
import { bridge } from "@kiwi/secrets/secrets.ts"

export type AgentPort = Pick<KiwiBridge, "agentNew" | "agents" | "agentStop" | "agentRestart" | "chooseFolder">

let stand: AgentPort | null = null

export function standInAgents(port: AgentPort): void {
  stand = port
}

export function agentPort(): AgentPort | null {
  if (stand) return stand
  if (/^Win/.test(navigator.platform)) return null
  const b = bridge()
  return b && typeof b.agentNew === "function" && typeof b.agents === "function" && typeof b.chooseFolder === "function" ? b : null
}
