import { GENERAL_ROOM } from "./protocol.ts";
import { MAX_WAKE } from "./push.ts";
import { isPerson, personOf, sentTo, type RoomMember } from "./room-rules.ts";
import { answersDecisions } from "./state/people.ts";
import type { ChannelState } from "./state/types.ts";

export interface WakeSend {
  to?: readonly string[];
  esc?: boolean;
  kind?: string;
  room?: string;
  ev?: unknown;
  permission?: unknown;
  handoff?: unknown;
  step?: unknown;
}

interface WakeRoom {
  readonly members?: readonly Pick<RoomMember, "name">[];
  readonly dm?: true;
}

export interface WakeState {
  readonly members: ChannelState["members"];
  readonly rooms: ReadonlyMap<string, WakeRoom>;
}

function calledBy({ members }: WakeState, me: string, s: WakeSend, room: WakeRoom | undefined): readonly string[] {
  if (s.esc) {
    const decide = s.handoff || s.permission || s.step ? [] : [...members.keys()].filter((name) => answersDecisions(members, name));
    return [...(s.to ?? []), ...decide];
  }
  const mine = members.get(me);
  if (!mine || !isPerson(mine)) return [];
  if (room?.dm) return sentTo(room, me, members) ? [...members.keys()].filter((name) => sentTo(room, name, members)) : [];
  return s.kind === "ask" ? (s.to ?? []) : [];
}

export function wakeList(state: WakeState, me: string, s: WakeSend): string[] {
  if (s.kind === "event" || s.ev !== undefined) return [];
  const { members } = state;
  const open = (s.room ?? GENERAL_ROOM) === GENERAL_ROOM;
  const room = state.rooms.get(s.room ?? GENERAL_ROOM);
  const named = new Set(calledBy(state, me, s, room));
  const seats = [...members.values()];
  const mine = members.get(me);
  const people = new Set<string>();
  for (const name of named) {
    const seat = members.get(name);
    if (seat?.active && isPerson(seat)) people.add(personOf(seat, seats));
  }
  if (mine) people.delete(personOf(mine, seats));
  return seats
    .filter((x) => x.active && isPerson(x) && x.name !== me && people.has(personOf(x, seats)) && (open || sentTo(room, x.name, members)))
    .map((x) => x.pk)
    .slice(0, MAX_WAKE);
}
