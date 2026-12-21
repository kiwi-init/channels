import { liveOf } from "~/doing"
import type { Channel, HomeAgent, HomeChannel, Person } from "~/model"
import { nickname } from "~/names"

export interface Crew extends Pick<HomeChannel, "lead" | "leadName"> {
  agents: Pick<HomeAgent, "name" | "person" | "state">[]
}

function stateOf(p: Person): HomeAgent["state"] {
  if (p.presence === "offline") return "away"
  const live = liveOf(p)
  return live?.busy ? "working" : live ? "waiting" : "idle"
}

export function crewOf(c: Pick<Channel, "lead" | "people" | "nicknames">): Crew {
  const lead = c.lead ?? null
  return {
    lead,
    leadName: lead ? nickname(c, lead) : null,
    agents: c.people.filter((p) => p.kind === "agent" && !p.you && !p.left).map((p) => ({ name: p.name, person: p, state: stateOf(p) })),
  }
}
