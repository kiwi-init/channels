import type { Frozen } from "./types.ts";
import { GENERAL_ROOM, ignored, type Message } from "../protocol.ts";
import { rootOf, shutTo, type Shut } from "../room-rules.ts";
import { MAIN, ownPlace, placeKey, placeOfMessage, placeParent, roomOfNew, specRoomOf, type Filed } from "./places.ts";
import { wireRoom } from "./rooms.ts";
import type { ChannelState, Place } from "./types.ts";

const THREAD_STEPS = 100;

export interface Whereabouts {
  room: string | undefined;
  lands: string | undefined;
  place: Frozen<Place>;
  start: number;
  kept: boolean;
  agrees: boolean;
}

type Known = Omit<Filed, "askHeads">;

const realPlace = (state: Pick<ChannelState, "tasks">, place: Frozen<Place>): Frozen<Place> => (place.kind === "task" && !state.tasks.has(place.task) ? MAIN : place);

const wired = (state: Pick<ChannelState, "rooms">, room: string): string => wireRoom(state, room).room ?? GENERAL_ROOM;

export type Unsent = Pick<Message, "from"> & Partial<Pick<Message, "re" | "room" | "task" | "to" | "dm">>;

const unsent = (m: Unsent) => ({ ...m, kind: "msg" as const, seq: Number.MAX_SAFE_INTEGER });

export function shutOut(state: Known, m: Unsent): { room: string; why: Shut } | undefined {
  const { said } = roomOfNew(state, unsent(m));
  const why = shutTo(state, said, m.from);
  return why === null ? undefined : { room: said, why };
}

export function straysTo(state: Known, m: Unsent, at: Pick<Whereabouts, "place" | "room">): string | undefined {
  const next = unsent(m);
  const place = realPlace(state, placeOfMessage(state, next));
  const { room } = roomOfNew(state, next);
  const samePlace = placeKey(place) === placeKey(at.place);
  const sameRoom = at.room === undefined || (place.kind === "main" ? room === at.room : wired(state, room) === wired(state, at.room));
  return samePlace && sameRoom ? undefined : room;
}

export function* whereabouts(state: Known, seq: number): Generator<number, Whereabouts | null, Message | null | undefined> {
  const at = state.placeOf.get(seq);
  const atRoom = state.roomOf.get(seq);
  const real = (place: Frozen<Place>) => realPlace(state, place);
  let asked: string | undefined;
  const found = (start: number, room: string | undefined, top: Frozen<Place>): Whereabouts => {
    const place = real(top);
    const samePlace = at === undefined || placeKey(real(at)) === placeKey(place);
    const wire = (id: string) => wired(state, id);
    const sameRoom = atRoom === undefined || room === undefined || wire(atRoom) === wire(room);
    const said = room === GENERAL_ROOM ? (atRoom ?? room) : (room ?? atRoom);
    const ofSpec = (said ?? GENERAL_ROOM) === GENERAL_ROOM ? specRoomOf({ tasks: state.tasks, specs: state.specs, placeOf: new Map([[seq, place]]) }, seq, undefined) : undefined;
    const above = atRoom === undefined && place.kind === "main" && (said ?? GENERAL_ROOM) === GENERAL_ROOM ? (asked ?? state.specs.get(start)?.room) : undefined;
    const lands = ofSpec ?? above ?? said;
    return { room: said === undefined ? undefined : lands, lands, place, start, kept: state.isRecent(seq), agrees: samePlace && sameRoom };
  };
  let up = seq;
  for (let step = 0; step < THREAD_STEPS; step++) {
    asked ??= state.specs.get(up)?.room;
    const place = state.placeOf.get(up);
    const root = state.threadOf.get(up);
    if (place && root !== undefined && state.holds(root) && state.threadOf.get(root) === root) {
      const room = state.roomOf.get(up) ?? state.roomOf.get(root);
      if (room !== undefined || place.kind !== "main") return found(root, room, place);
    }
    if (root !== undefined && root < up) {
      up = root;
      continue;
    }
    const m = yield up;
    if (!m || !m.sigOk || ignored(state.trust.get(up)) || m.ev?.op === "room.msg") return null;
    if (m.room && m.room !== GENERAL_ROOM) return found(up, m.room, place ?? MAIN);
    const parent = placeParent(m);
    if (parent === undefined) return found(up, state.roomOf.get(up) ?? (m.kind === "event" ? undefined : GENERAL_ROOM), place ?? ownPlace(state, m));
    up = parent;
  }
  return null;
}

export type ThreadRoute = { task?: number; to?: string[]; dm?: true } | { refused: string };

const BETWEEN_OTHERS = "that message is in a direct thread between two others: nothing was sent";
const UNSURE = "that message answers an older one from another conversation, so an answer could land in the wrong place: nothing was sent (write a new message instead)";

export function partnerIn(state: Pick<ChannelState, "members">, me: string, place: Frozen<Place>): string | undefined {
  const mine = rootOf(me, state.members);
  return place.kind === "dm" && place.with.includes(mine) ? place.with.find((n) => n !== mine) : undefined;
}

export function threadRoute(state: Pick<ChannelState, "members">, me: string, at: Pick<Whereabouts, "place" | "kept" | "agrees">, to: readonly string[] | undefined): ThreadRoute {
  if (!at.agrees) return { refused: UNSURE };
  if (at.place.kind === "main") return {};
  if (at.place.kind === "task") return at.kept ? {} : { task: at.place.task };
  const other = partnerIn(state, me, at.place);
  if (other === undefined) return { refused: BETWEEN_OTHERS };
  const seats = to?.length ? to : [other];
  if (seats.some((name) => rootOf(name, state.members) !== other))
    return { refused: `that message is in a direct thread with @${other}, and an answer there goes to @${other} only: nothing was sent` };
  return { to: [seats.find((name) => state.members.get(name)?.active) ?? seats[0]!], dm: true };
}
