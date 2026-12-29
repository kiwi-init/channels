export const IMAGES = { db: "kiwi-drafts", store: "files", version: 1 } as const;

export interface Carried {
  settings: [string, string][];
  images: [string, unknown][];
}

interface Count {
  kept: number;
  refused: number;
}

export interface CarriedIn {
  settings: Count & { brought: string[] };
  images: Count & { brought: number };
}

export type CarriedPart = { settings: CarriedIn["settings"] } | { images: CarriedIn["images"] };

const isRow = (v: unknown): v is [string, unknown] => Array.isArray(v) && v.length === 2 && typeof v[0] === "string";
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const count = (v: unknown): number => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : 0);

export function carriedOf(v: unknown): Carried | null {
  if (!isObject(v) || !Array.isArray(v["settings"]) || !Array.isArray(v["images"])) return null;
  return { settings: v["settings"].filter(isRow).filter((r): r is [string, string] => typeof r[1] === "string"), images: v["images"].filter(isRow) };
}

export function carriedPartOf(v: unknown): CarriedPart | null {
  if (!isObject(v)) return null;
  const { settings, images } = v;
  if (isObject(settings)) {
    const names = Array.isArray(settings["brought"]) ? settings["brought"].filter((n): n is string => typeof n === "string") : [];
    return { settings: { brought: names, kept: count(settings["kept"]), refused: count(settings["refused"]) } };
  }
  if (isObject(images)) return { images: { brought: count(images["brought"]), kept: count(images["kept"]), refused: count(images["refused"]) } };
  return null;
}

const NAMED: readonly [string, string][] = [
  ["kiwi:drafts", "text drafts"],
  ["ui.prefs", "settings"],
  ["ui.language", "language"],
];

export function carriedLine(part: CarriedPart): string {
  const said = (what: string, brought: number, c: Count): string =>
    `${brought} ${what} came over${c.kept ? `, ${c.kept} left as they were here` : ""}${c.refused ? `, ${c.refused} refused by the page's storage` : ""}`;
  if ("images" in part) return `the older app's page storage: ${said("drafts' images", part.images.brought, part.images)}`;
  const { settings } = part;
  const among = NAMED.filter(([key]) => settings.brought.includes(key)).map(([, name]) => name);
  return `the older app's page storage: ${said("saved values", settings.brought.length, settings)}${among.length ? ` (with its ${among.join(", ")})` : ""}`;
}
