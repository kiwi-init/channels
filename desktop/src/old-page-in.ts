import type { Carried, CarriedIn } from "./old-page-carry.ts";

const BY_PLACE: ReadonlySet<string> = new Set(["kiwi:drafts", "kiwi:stash", "kiwi:unsent"]);

function placesIn(text: string): Record<string, unknown> {
  try {
    const got: unknown = JSON.parse(text);
    return typeof got === "object" && got !== null && !Array.isArray(got) ? { ...got } : {};
  } catch {
    // Text that isn't a map holds nothing the page could show.
    return {};
  }
}

function joined(key: string, old: string, here: string): string {
  if (!BY_PLACE.has(key)) return here;
  const mine = placesIn(here);
  const extra = Object.entries(placesIn(old)).filter(([place]) => !Object.hasOwn(mine, place));
  return extra.length ? JSON.stringify(Object.fromEntries([...extra, ...Object.entries(mine)])) : here;
}

export function settingsIn(shelf: Pick<Storage, "getItem" | "setItem">, settings: Carried["settings"]): CarriedIn["settings"] {
  const got = { brought: [] as string[], kept: 0, refused: 0 };
  for (const [key, value] of settings) {
    try {
      const here = shelf.getItem(key);
      const next = here === null ? value : joined(key, value, here);
      if (next === here) got.kept++;
      else {
        shelf.setItem(key, next);
        got.brought.push(key);
      }
    } catch {
      // Storage that is full or off refuses this one; the rest still get their turn, and the log counts it.
      got.refused++;
    }
  }
  return got;
}
