import type { Carried, CarriedIn } from "./old-page-carry.ts";

export function settingsIn(shelf: Pick<Storage, "getItem" | "setItem">, settings: Carried["settings"]): CarriedIn["settings"] {
  const got = { brought: [] as string[], kept: 0, refused: 0 };
  for (const [key, value] of settings) {
    try {
      if (shelf.getItem(key) !== null) got.kept++;
      else {
        shelf.setItem(key, value);
        got.brought.push(key);
      }
    } catch {
      // Storage that is full or off refuses this one; the rest still get their turn, and the log counts it.
      got.refused++;
    }
  }
  return got;
}
