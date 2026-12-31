declare const reader: unique symbol;
export type Reader = string & { readonly [reader]: true };

const KEPT = ["mc.places-seen.", "mc.places-sent.", "mc.rooms-from.", "kiwi:asides-from:", "kiwi:asides-together:", "kiwi:unopened:"];
const adopted = new Set<string>();

const named = (room: string, pk: string): Reader => `${room}:${pk}` as Reader;

function adopt(room: string, to: Reader): void {
  if (adopted.has(room)) return;
  adopted.add(room);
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
  adopt(room, is);
  return is;
}

export function readerLeaving(room: string, pk: string, isLast: boolean): Reader {
  if (isLast) {
    adopted.delete(room);
    try {
      for (const kind of KEPT) localStorage.removeItem(kind + room);
    } catch {
      // Without storage there is nothing on the disk to forget.
    }
  }
  return named(room, pk);
}
