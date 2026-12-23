import { inlineText } from "./membership.ts";
import type { ChannelState } from "./state/types.ts";

export const endedKey = (name: string): string => `ended.${name}`;

export const STOPPED = "stopped";

export const endHolds = (note: { at: number } | undefined, joined = 0): boolean => !!note && joined <= note.at;

function endOf(state: Pick<ChannelState, "facts" | "members">, name: string): string | null {
  const fact = state.facts.get(endedKey(name));
  return fact && endHolds({ at: fact.ts }, state.members.get(name)?.joined) ? fact.value : null;
}

export const isEnded = (state: Pick<ChannelState, "facts" | "members">, name: string): boolean => endOf(state, name) !== null;

export function endWords(state: Pick<ChannelState, "facts" | "members">, name: string): string | null {
  const why = endOf(state, name);
  return why === null || why === STOPPED ? why : `ended: ${inlineText(why, 200)}`;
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
