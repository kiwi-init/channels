import type { Frozen } from "../state/types.ts";
import { GENERAL_ROOM } from "../protocol.ts";
import { sentHere } from "../room-rules.ts";
import { placeFromKey, placeKey } from "../state/places.ts";
import { openToAll } from "../state/rooms.ts";
import type { ChannelState, Place } from "../state/types.ts";

export type DocWhere = Place | { kind: "room"; room: string };

export const docThread = (w: Frozen<DocWhere>): string => (w.kind === "room" ? (w.room === GENERAL_ROOM ? "main" : `room:${w.room}`) : placeKey(w));

export function docTakesRoom(state: Pick<ChannelState, "rooms" | "members">, thread: string, room: string): boolean {
  if (openToAll(state, room) || thread === docThread({ kind: "room", room })) return true;
  const place = placeFromKey(thread);
  return place?.kind === "dm" && place.with.every((name) => sentHere(state, room, name));
}
