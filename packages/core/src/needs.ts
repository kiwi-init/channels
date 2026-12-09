import type { Card } from "./protocol.ts";
import type { ChannelState } from "./state/types.ts";
import { isPerson } from "./state/people.ts";

const TAG_MAX = 40;

export function cleanNeeds(given: readonly string[] | string): string[] {
  const words = typeof given === "string" ? given.split(/[\s,]+/) : given;
  return [...new Set(words.map((w) => String(w).trim().toLowerCase()).filter((w) => w && w.length <= TAG_MAX))];
}

function has(card: Card | undefined): Set<string> {
  if (!card) return new Set();
  return new Set([...(card.tools ?? []), card.os ?? "", card.arch ?? ""].map((t) => t.trim().toLowerCase()).filter(Boolean));
}

export function fits(card: Card | undefined, needs: readonly string[]): { ok: boolean; missing: string[] } {
  const there = has(card);
  const missing = cleanNeeds(needs).filter((n) => !there.has(n));
  return { ok: missing.length === 0, missing };
}

export function missingFor(state: Pick<ChannelState, "members">, needs: readonly string[]): string[] {
  const wanted = cleanNeeds(needs);
  if (!wanted.length) return [];
  let best = wanted;
  for (const m of state.members.values()) {
    if (!m.active || isPerson(m) || m.kind === "computer") continue;
    const { missing } = fits(m.card, wanted);
    if (missing.length < best.length) best = missing;
    if (!best.length) break;
  }
  return best;
}
