import type { Message } from "@kiwi/core/protocol.ts";
import { fold, type FoldBase, type GuardFloor, type Roster } from "@kiwi/core/state.ts";
import type { RoomsSetting } from "@kiwi/core/client.ts";

const WAITS_AT_LEAST = 800;

const FAILED_AT_MOST = 100;

export const newestFailed = (failed: Iterable<number>, base: FoldBase | null): Set<number> =>
  new Set(
    [...new Set(failed)]
      .filter((seq) => seq > (base?.n ?? 0))
      .sort((a, b) => a - b)
      .slice(-FAILED_AT_MOST),
  );

const slackOf = (keep: number): number => Math.max(50, keep >> 2);

export function trimmed(
  messages: readonly Message[],
  roster: Roster,
  now: number,
  rooms: RoomsSetting | null,
  guard: GuardFloor | null,
  base: FoldBase | null,
  keep: number,
  slack = slackOf(keep),
  failed: Iterable<number> = [],
): FoldBase | null {
  if (messages.length <= keep + slack) return null;
  const passed = Math.max(base?.n ?? 0, messages.at(-Math.max(2 * keep, WAITS_AT_LEAST) - 1)?.seq ?? 0);
  const stop = Math.min(...[...failed].filter((seq) => seq > passed));
  const out = messages.slice(0, messages.length - keep).filter((m) => m.seq < stop);
  if (!out.length) return null;
  let next: FoldBase | null = null;
  fold(out, roster, now, rooms, guard, base, (b) => (next = b));
  return next;
}
