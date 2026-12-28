import { neverState, stateIn, type AgentState } from "~/agent-state"
import type { Channel, HomeAgent, HomeChannel } from "~/model"
import { nickname } from "~/names"

export interface Crew extends Pick<HomeChannel, "lead" | "leadName"> {
  agents: Pick<HomeAgent, "name" | "person" | "state">[]
}

function homeState(state: AgentState): HomeAgent["state"] {
  switch (state.kind) {
    case "working":
    case "waiting":
    case "deaf":
    case "stopped":
      return state.kind
    case "ended":
    case "off":
      return "away"
    case "starting":
    case "unarmed":
    case "limit":
    case "command":
    case "unsure":
    case "listening":
    case "asleep":
      return "idle"
    default:
      return neverState(state)
  }
}

export function crewOf(c: Pick<Channel, "lead" | "people" | "nicknames" | "facts">): Crew {
  const lead = c.lead ?? null
  return {
    lead,
    leadName: lead ? nickname(c, lead) : null,
    agents: c.people.filter((p) => p.kind === "agent" && !p.you && !p.left).map((p) => ({ name: p.name, person: p, state: homeState(stateIn(c, p)) })),
  }
}
