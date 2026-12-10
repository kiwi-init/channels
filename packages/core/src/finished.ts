import type { ChannelState } from "./state/types.ts";

export const endedKey = (name: string): string => `ended.${name}`;

export interface Finished {
  name: string;
  tasks: number[];
}

export function finishedAgents(state: Pick<ChannelState, "members" | "tasks">, spawned: Iterable<string>): Finished[] {
  const out: Finished[] = [];
  for (const name of new Set(spawned)) {
    const m = state.members.get(name);
    if (!m?.active || m.kind === "human" || m.owner) continue;
    const owned = [...state.tasks.values()].filter((t) => t.owner === name);
    if (!owned.length || owned.some((t) => t.state !== "done" && !t.cancelled && !t.archived)) continue;
    out.push({ name, tasks: owned.map((t) => t.id).sort((a, b) => a - b) });
  }
  return out;
}

export function endedNow(fact: { at: number } | undefined, lastTurnAt: number | undefined): boolean {
  return !!fact && (lastTurnAt === undefined || lastTurnAt <= fact.at);
}
