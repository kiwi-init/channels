import type { Frozen } from "./types.ts";
import { GENERAL_ROOM, ignored, type Message } from "../protocol.ts";
import { rootOf } from "../room-rules.ts";
import { MAIN, ownPlace, placeParent, specRoomOf } from "./places.ts";
import type { ChannelState, Place } from "./types.ts";

const THREAD_STEPS = 100;

export interface Whereabouts {
  room: string | undefined;
  lands: string | undefined;
  place: Frozen<Place>;
  start: number;
  kept: boolean;
}

type Known = Pick<ChannelState, "placeOf" | "roomOf" | "tasks" | "members" | "trust" | "specs">;

export function* whereabouts(state: Known, seq: number): Generator<number, Whereabouts | null, Message | null | undefined> {
  const at = state.placeOf.get(seq);
  const from = (start: number, room: string | undefined, found: Frozen<Place>): Whereabouts => {
    const place = at ?? (found.kind === "task" && !state.tasks.has(found.task) ? MAIN : found);
    const lands = (room ?? GENERAL_ROOM) === GENERAL_ROOM ? (specRoomOf(state, seq, undefined) ?? room) : room;
    return { room, lands, place, start, kept: at !== undefined };
  };
  let up = seq;
  for (let step = 0; step < THREAD_STEPS; step++) {
    const place = state.placeOf.get(up);
    const room = state.roomOf.get(up);
    if (place && room !== undefined) return from(up, room, place);
    const m = yield up;
    if (!m || !m.sigOk || ignored(state.trust.get(up)) || m.ev?.op === "room.msg") return null;
    if (m.room && m.room !== GENERAL_ROOM) return from(up, m.room, MAIN);
    const parent = placeParent(m);
    if (parent === undefined) return from(up, m.kind === "event" ? undefined : GENERAL_ROOM, place ?? ownPlace(state, m));
    up = parent;
  }
  return null;
}

export type ThreadRoute = { task?: number; to?: string[]; dm?: true } | { refused: string };

export function threadRoute(state: Pick<ChannelState, "members">, me: string, place: Frozen<Place>, to: readonly string[] | undefined): ThreadRoute {
  if (place.kind === "main") return {};
  if (place.kind === "task") return { task: place.task };
  const root = (name: string) => rootOf(name, state.members);
  const mine = root(me);
  const other = place.with.find((n) => n !== mine);
  if (!other || !place.with.includes(mine)) return { refused: "that message is in a direct thread between two others: nothing was sent" };
  const seats = to?.length ? to : [other];
  const one = seats.find((name) => state.members.get(name)?.active) ?? seats[0]!;
  if (seats.some((name) => root(name) !== other)) return { refused: `that message is in a direct thread with @${other}, and an answer there goes to @${other} only: nothing was sent` };
  return { to: [one], dm: true };
}
