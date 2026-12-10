import { COMMIT_RE } from "./agent-start.ts";
import { MAX_ROOM_NAME } from "./protocol.ts";
import type { Room } from "./state/types.ts";
import type { Turn } from "./turns.ts";

const SUFFIX = "-fork";

export const forkBranch = (handle: string): string => `kiwi/fork-${handle}`;

export function specOfRoom(room: string): number | null {
  const m = /^spec:(\d+)$/.exec(room);
  return m ? Number(m[1]) : null;
}

export function forkSeats(owners: Iterable<string | undefined>, lead: string | null | undefined): Set<string> {
  const seats = new Set<string>();
  for (const o of owners) if (o) seats.add(o);
  if (seats.size && lead) seats.add(lead);
  return seats;
}

export function forkPoint(turns: readonly Turn[], seats: ReadonlySet<string>, at: number): Turn | null {
  let best: Turn | null = null;
  for (const t of turns) if (t.at <= at && t.commit !== null && COMMIT_RE.test(t.commit) && (!seats.size || seats.has(t.seat)) && (!best || t.at >= best.at)) best = t;
  return best;
}

export interface Kickoff {
  handle: string;
  room: string;
  at: number;
  commit: string;
  branch: string;
  ask?: number;
}

export function forkKickoff(f: Kickoff): string {
  return [
    `@${f.handle} this room forks #${f.room} as it stood at ${new Date(f.at).toISOString().slice(0, 16).replace("T", " ")} UTC.`,
    `Your worktree is on \`${f.branch}\`, cut at \`${f.commit.slice(0, 12)}\`.`,
    f.ask !== undefined ? `Carry spec #${f.ask} on from that point (\`kiwi show ${f.ask}\`), your own way.` : "Carry the work on from that point, your own way.",
    `What led there is in \`kiwi log --room ${f.room}\`. What #${f.room} did after it is the other path, so post your progress here and people can compare the two.`,
  ].join(" ");
}

export function forkName(rooms: Iterable<Pick<Room, "name">>, base: string): string {
  const taken = new Set([...rooms].map((r) => r.name.toLowerCase()));
  const stem = (tail: string) => `${base.slice(0, MAX_ROOM_NAME - tail.length).replace(/-+$/, "")}${tail}`;
  for (let n = 1; ; n++) {
    const name = stem(n === 1 ? SUFFIX : `${SUFFIX}-${n}`);
    if (!taken.has(name.toLowerCase())) return name;
  }
}
