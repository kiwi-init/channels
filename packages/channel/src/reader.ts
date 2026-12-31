import { firstSeatOf, seatsOf } from "./store.ts";

declare const reader: unique symbol;
export type Reader = string & { readonly [reader]: true };

const KEPT = ["mc.places-seen.", "mc.places-sent.", "mc.rooms-from.", "kiwi:asides-from:", "kiwi:asides-together:", "kiwi:unopened:"];
const adopted = new Set<Reader>();

const named = (room: string, pk: string): Reader => `${room}:${pk}` as Reader;
export const roomOf = (reader: Reader): string => reader.slice(0, reader.indexOf(":"));
export const readersIn = (room: string): Reader[] => seatsOf(room).map((pk) => named(room, pk));
const ownsOldMarks = (room: string, pk: string): boolean => (firstSeatOf(room) ?? pk) === pk;

function adopt(room: string, to: Reader): void {
  for (const kind of KEPT)
    try {
      const was = localStorage.getItem(kind + room);
      if (was === null) continue;
      if (localStorage.getItem(kind + to) === null) localStorage.setItem(kind + to, was);
      localStorage.removeItem(kind + room);
    } catch {
      // Without storage, or with a full one, what isn't moved stays where it is and is tried again at the next start.
    }
}

export function readerOf(room: string, pk: string): Reader {
  const is = named(room, pk);
  if (!adopted.has(is) && ownsOldMarks(room, pk)) {
    adopted.add(is);
    adopt(room, is);
  }
  return is;
}

export function readerLeaving(room: string, pk: string): Reader {
  const is = named(room, pk);
  adopted.delete(is);
  if (ownsOldMarks(room, pk))
    try {
      for (const kind of KEPT) localStorage.removeItem(kind + room);
    } catch {
      // Without storage there is nothing on the disk to forget.
    }
  return is;
}
