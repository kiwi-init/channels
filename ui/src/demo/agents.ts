import type { OwnAgentView } from "../../../desktop/src/bridge.ts"
import { standInAgents } from "~/agents/port"

const OWN: OwnAgentView[] = [
  { pane: "%1", name: "win", dir: "/Users/maya/www/kiwi", dead: false, activity: "working", seat: { code: "kiwi", as: "win" } },
  { pane: "%2", name: "atlas", dir: "/Users/maya/www/kiwi", dead: false, activity: "waiting", seat: { code: "kiwi", as: "atlas" } },
  { pane: "%3", name: "ridge", dir: "/Users/maya/www/site", dead: true, activity: null, seat: { code: "kiwi", as: "ridge" } },
]

export function demoAgents(): void {
  let next = 4
  standInAgents({
    agentNew: async () => ({ ok: true, pane: `%${next++}` }),
    agents: async () => OWN,
    agentStop: async (pane) => ({ ok: true, pane }),
    agentRestart: async (pane) => ({ ok: true, pane }),
    chooseFolder: async () => "/Users/maya/www/kiwi",
  })
}
