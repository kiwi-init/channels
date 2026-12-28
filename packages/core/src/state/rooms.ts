import type { Frozen } from "./types.ts";
import { inlineText } from "../membership.ts";
import { GENERAL_ROOM, MAX_ROOM_NAME, type Message } from "../protocol.ts";
import { specTitle } from "./specs.ts";
import type { AskHead, ChannelState, Room, Spec } from "./types.ts";

export const roomOfMessage = (state: Pick<ChannelState, "roomOf">, m: Pick<Message, "seq" | "room">): string => state.roomOf.get(m.seq) ?? m.room ?? GENERAL_ROOM;

export function roomName(name: unknown): string {
  return inlineText(name, MAX_ROOM_NAME);
}

export function findRoom(state: ChannelState, nameOrId: string): Frozen<Room | null> {
  const t = nameOrId.trim().replace(/^#/, "");
  const named = [...state.rooms.values()].filter((r) => r.name.toLowerCase() === t.toLowerCase());
  return state.rooms.get(t) ?? named.find((r) => r.spec === undefined) ?? named[0] ?? null;
}

const SLUG_RE = /[^a-z0-9]+/g;

export const specRoomId = (ask: number): string => `spec:${ask}`;

export const withoutDeletedName = (room: Room, deleted: ReadonlyMap<number, number>): Room => (room.spec !== undefined && deleted.has(room.spec) ? { ...room, name: `spec-${room.spec}` } : room);

export function specRoom(rooms: ReadonlyMap<string, Room>, spec: Pick<Spec, "ask" | "text">, head: Pick<AskHead, "goal" | "words"> | undefined, by: string, at: number): Room {
  const id = specRoomId(spec.ask);
  const slug =
    specTitle(spec, head)
      .toLowerCase()
      .replace(SLUG_RE, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, MAX_ROOM_NAME)
      .replace(/-+$/, "") || `spec-${spec.ask}`;
  const taken = (name: string) => [...rooms.values()].some((r) => !r.members && r.name.toLowerCase() === name);
  const tail = `-${spec.ask}`;
  const name = taken(slug) ? `${slug.slice(0, MAX_ROOM_NAME - tail.length).replace(/-+$/, "")}${tail}` : slug;
  return { id, name, createdBy: by, at, spec: spec.ask };
}

export const wireRoom = (state: Pick<ChannelState, "rooms">, room: string | undefined): { room?: string; spec?: number } => {
  const spec = room === undefined ? undefined : state.rooms.get(room)?.spec;
  return spec !== undefined ? { spec } : room !== undefined ? { room } : {};
};

export function newRoomId(): string {
  const abc = "abcdefghijklmnopqrstuvwxyz0123456789";
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => abc[b % abc.length]).join("");
}
