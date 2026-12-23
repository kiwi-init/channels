import type { ChannelState } from "./state/types.ts";

export const endedKey = (name: string): string => `ended.${name}`;

export function isEnded(state: Pick<ChannelState, "facts" | "members">, name: string): boolean {
  const fact = state.facts.get(endedKey(name));
  return !!fact && (state.members.get(name)?.joined ?? 0) <= fact.ts;
}

export function backAfterEnd(ended: { seq: number }, last: { seq: number; session: string } | undefined, session: string): boolean {
  return !!last && (last.seq > ended.seq || last.session !== session);
}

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

export function endedNow(fact: { at: number } | undefined, turns: readonly { at: number; session: string }[], joined?: number): boolean {
  if (!fact || (joined !== undefined && joined > fact.at)) return false;
  const after = turns.filter((turn) => turn.at > fact.at);
  if (after.length > 1) return false;
  const before = turns.findLast((turn) => turn.at <= fact.at);
  return !after[0] || !before || after[0].session === before.session;
}
