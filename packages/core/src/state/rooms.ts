import type { Frozen } from "./types.ts";
import { inlineText } from "../membership.ts";
import { GENERAL_ROOM, MAX_ROOM_NAME, type Message } from "../protocol.ts";
import { sentHere } from "../room-rules.ts";
import { specTitleOf } from "./specs.ts";
import type { ChannelState, Room, Spec } from "./types.ts";

export const roomOfMessage = (state: Pick<ChannelState, "roomOf">, m: Pick<Message, "seq" | "room">): string => state.roomOf.get(m.seq) ?? m.room ?? GENERAL_ROOM;

export const messageSentTo = (state: Pick<ChannelState, "roomOf" | "rooms" | "members">, m: Pick<Message, "seq" | "room">, name: string): boolean => sentHere(state, roomOfMessage(state, m), name);

export function openToAll(state: Pick<ChannelState, "rooms">, id: string): boolean {
  const room = state.rooms.get(id);
  return id === GENERAL_ROOM || (room !== undefined && room.members === undefined);
}

export const OUTSIDE_ROOM = "from a room you are not in";

export const unlessOutside = (state: Parameters<typeof messageSentTo>[0], messages: readonly Pick<Message, "seq" | "room">[], me: string, text: string): string =>
  messages.every((m) => messageSentTo(state, m, me)) ? text : OUTSIDE_ROOM;

export function roomName(name: unknown): string {
  return inlineText(name, MAX_ROOM_NAME);
}

const typedRoom = (nameOrId: string): string => nameOrId.trim().replace(/^#/, "");

export function findRoom(state: Pick<ChannelState, "rooms">, nameOrId: string): Frozen<Room | null> {
  const t = typedRoom(nameOrId);
  return state.rooms.get(t) ?? [...state.rooms.values()].find((r) => r.spec === undefined && r.name.toLowerCase() === t.toLowerCase()) ?? null;
}

const slugged = (title: string): string =>
  title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_ROOM_NAME)
    .replace(/-+$/, "");

function earlierNames({ ask, text }: Pick<Spec, "ask" | "text">): string[] {
  const slug = slugged(specTitleOf(text) ?? "");
  const tail = `-${ask}`;
  return slug ? [slug, `${slug.slice(0, MAX_ROOM_NAME - tail.length).replace(/-+$/, "")}${tail}`] : [];
}

export function noRoom(state: Pick<ChannelState, "rooms" | "specs">, nameOrId: string): string {
  const t = typedRoom(nameOrId).toLowerCase();
  const meant = [...state.rooms.values()].flatMap(({ spec: ask, name }) => {
    const live = ask === undefined ? undefined : state.specs.get(ask);
    return ask !== undefined && (name === t || (live && earlierNames(live).includes(t))) ? [ask] : [];
  });
  const ids = meant.sort((a, b) => a - b).map((ask) => `#${specRoomId(ask)}`);
  return `no room ${nameOrId}: kiwi rooms lists them${ids.length ? `. A spec's room goes by its number: ${ids.join(", ")}` : ""}`;
}

export const specRoomId = (ask: number): string => `spec:${ask}`;

export const specRoom = (ask: number, by: string, at: number): Room => ({ id: specRoomId(ask), name: `spec-${ask}`, createdBy: by, at, spec: ask });

export const namedByNumber = (room: Room): Room => (room.spec === undefined ? room : { ...room, name: `spec-${room.spec}` });

export const wireRoom = (state: Pick<ChannelState, "rooms">, room: string | undefined): { room?: string; spec?: number } => {
  const spec = room === undefined ? undefined : state.rooms.get(room)?.spec;
  return spec !== undefined ? { spec } : room !== undefined ? { room } : {};
};

export function newRoomId(): string {
  const abc = "abcdefghijklmnopqrstuvwxyz0123456789";
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => abc[b % abc.length]).join("");
}
