import { existsSync, lstatSync, readdirSync, readFileSync, rmdirSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { generateIdentity, withExchangeKey, type Identity } from "@kiwi/core/identity.ts";
import { lockedConfig, type Config } from "./file.ts";
import { home, safe, writePrivate } from "./paths.ts";

const nobody: ReadonlySet<string> = new Set();

const sharedPath = (name: string): string => join(home(), "identities", `${safe(name)}.json`);

const keyPath = (name: string, roomId: string): string => join(identityDir(roomId), `${safe(name)}.json`);

export const keyFileHere = (name: string, roomId: string): boolean => isThere(keyPath(name, roomId));

const notTheirs = (path: string, name: string): Error => new Error(`${path} doesn't hold ${name}'s key, so it isn't used and nothing was changed`);

const mayBeAKey = (path: string): Error => new Error(`couldn't read ${path}, which may be somebody's key, so nothing was changed`);

const entries = (cfg: Config, closed?: string): unknown[] => {
  const aside: unknown = cfg.aside ?? {};
  if (typeof aside !== "object" || aside === null || Array.isArray(aside)) throw new Error("the channels set aside in config.json can't be read, so nothing was changed");
  const open = Object.entries(cfg.channels).flatMap(([alias, c]) => (alias === closed ? [] : [c]));
  return [...open, ...Object.values(aside)];
};

function owned(c: unknown): { pk: string; roomId: string | null } | null {
  if (!c || typeof c !== "object" || ("ownerPk" in c && c.ownerPk != null && typeof c.ownerPk !== "string")) throw new Error("a channel in config.json can't be read, so nothing was changed");
  if (!("ownerPk" in c) || typeof c.ownerPk !== "string") return null;
  return { pk: c.ownerPk, roomId: "roomId" in c && typeof c.roomId === "string" ? c.roomId : null };
}

const ownedIn = (cfg: Config, closed?: string) => entries(cfg, closed).flatMap((c) => owned(c) ?? []);

const sameRoom = (a: string | null, b: string): boolean => a !== null && identityDir(a) === identityDir(b);

const fits = (k: Held): boolean => basename(k.path) === `${safe(k.name)}.json`;

const part = (key: object, k: "pk" | "sk" | "xsk"): string => text(Reflect.get(key, k)) ?? "";

const sameKey = (copy: object, original: object): boolean =>
  part(copy, "pk") === part(original, "pk") && part(copy, "sk") === part(original, "sk") && (!part(original, "xsk") || part(copy, "xsk") === part(original, "xsk"));

const ownersOf = (cfg: Config, roomId: string, closed?: string): ReadonlySet<string> =>
  new Set(
    ownedIn(cfg, closed)
      .filter((o) => sameRoom(o.roomId, roomId))
      .map((o) => o.pk),
  );

function keepCopies(cfg: Config, { name, pk: mine, key }: Held, from: string): void {
  if (!part(key, "sk")) return;
  for (const { pk, roomId } of ownedIn(cfg)) {
    if (pk !== mine || sameRoom(roomId, from)) continue;
    if (roomId === null) throw new Error(`${name}'s key owns a channel whose entry in config.json can't be read, so nothing was changed`);
    const places = [identityDir(roomId), join(home(), "identities")];
    if (places.some((dir) => keysAt(dir).held.some((k) => fits(k) && sameKey(k.key, key)))) continue;
    let free = name;
    let copy = keyPath(free, roomId);
    try {
      for (let n = 2; isThere(copy); n++) copy = keyPath((free = `${name.slice(0, 28)}-${n}`), roomId);
      writePrivate(copy, JSON.stringify({ ...key, name: free }, null, 2) + "\n");
    } catch (cause) {
      throw new Error(`couldn't copy ${name}'s key for the channel it owns to ${copy}, so nothing was changed`, { cause });
    }
    const saved = heldAt(copy);
    if (saved?.name !== free || !sameKey(saved.key, key)) throw new Error(`the copy of ${name}'s key in ${copy} isn't the same key, so nothing was changed`);
  }
}

export function keyAfter(cfg: Config, name: string, seat: SeatKey): string | null {
  if (ownedIn(cfg).some((o) => o.pk === seat.pk && !sameRoom(o.roomId, seat.roomId))) return "stays on this computer, because another channel uses it";
  const shared = sharedPath(name);
  return heldAt(shared)?.pk === seat.pk ? `stays in ${shared}, because other channels may use it` : null;
}

function holds(name: string, seat: SeatKey, owners: ReadonlySet<string>): Held | null {
  const path = keyPath(name, seat.roomId);
  if (!isThere(path)) return null;
  const held = heldAt(path);
  if (!held?.pk) throw mayBeAKey(path);
  if (held.pk !== seat.pk) throw new Error(`${name}'s key in this channel is no longer the one it was when this began, so nothing was changed`);
  if (held.name !== name) throw notTheirs(path, name);
  if (owners.has(held.pk)) throw new Error(`${name}'s key owns a channel on this computer, so it stays and nothing was changed`);
  return held;
}

function changeKey(name: string, roomId: string, was: string | null, next: Identity | null, cfg: Config | null): boolean {
  const path = keyPath(name, roomId);
  if (was === null && isThere(path)) throw new Error(`this computer already has a key named ${name} in this channel`);
  const held = was === null ? null : holds(name, { roomId, pk: was }, cfg ? ownersOf(cfg, roomId) : nobody);
  const kept = held && next?.pk === held.pk ? part(held.key, "xsk") : "";
  if (kept && kept !== next?.xsk) throw new Error(`another command changed ${name}'s key in this channel meanwhile, so nothing was changed: try again`);
  if (held && cfg) keepCopies(cfg, held, roomId);
  if (next) {
    writePrivate(path, JSON.stringify(next, null, 2) + "\n");
    const saved = heldAt(path);
    if (!saved || !sameKey(saved.key, next)) throw new Error(`${path} doesn't hold the key that was just written there`);
  } else if (held) rmSync(path);
  return held !== null;
}

export const keyStill = (cfg: Config, name: string, seat: SeatKey): boolean => holds(name, seat, ownersOf(cfg, seat.roomId)) !== null;

export const keysFit = (roomId: string): boolean => keysIn(roomId).held.every(fits);

export const dropKey = (cfg: Config, name: string, seat: SeatKey): boolean => changeKey(name, seat.roomId, seat.pk, null, cfg);

export const swapKey = (cfg: Config, seat: SeatKey, next: Identity): boolean => changeKey(next.name, seat.roomId, seat.pk, next, cfg);

export function dropRoomKeys(cfg: Config, roomId: string, closed?: string): void {
  const { held, unread } = keysIn(roomId);
  if (unread[0]) throw mayBeAKey(unread[0]);
  const owners = ownersOf(cfg, roomId, closed);
  const checked = held.flatMap((k) => {
    const { name, pk, path } = k;
    if (!fits(k)) throw notTheirs(path, basename(path, ".json"));
    if (!pk) throw mayBeAKey(path);
    return holds(name, { roomId, pk }, owners) ?? [];
  });
  for (const k of checked) keepCopies(cfg, k, roomId);
  for (const k of checked) rmSync(k.path);
  try {
    rmdirSync(identityDir(roomId));
  } catch {
    // Something other than a key is in the folder, or there is no folder: either way no key of a member is left.
  }
}

function readKey(path: string, name: string): Identity {
  const stored = JSON.parse(readFileSync(path, "utf8")) as Identity;
  if (stored?.name !== name) throw notTheirs(path, name);
  return stored;
}

export const keyOfFile = (name: string, roomId: string): Identity => readKey(keyPath(name, roomId), name);

export async function loadOrMakeIdentity(name: string, roomId: string): Promise<{ id: Identity; made: boolean }> {
  if (keyFileHere(name, roomId)) {
    const stored = keyOfFile(name, roomId);
    const id = await withExchangeKey(stored);
    if (id !== stored) lockedConfig(() => changeKey(name, roomId, stored.pk, id, null));
    return { id, made: false };
  }
  const shared = sharedPath(name);
  const made = !isThere(shared);
  const id = await (made ? generateIdentity(name) : withExchangeKey(readKey(shared, name)));
  const saved = lockedConfig(() => {
    if (keyFileHere(name, roomId)) return false;
    saveIdentity(id, roomId);
    return true;
  });
  return saved ? { id, made } : loadOrMakeIdentity(name, roomId);
}

export const loadIdentity = async (name: string, roomId: string): Promise<Identity> => (await loadOrMakeIdentity(name, roomId)).id;

export function saveIdentity(id: Identity, roomId: string): void {
  changeKey(id.name, roomId, null, id, null);
}

export function identityDir(roomId: string): string {
  return join(home(), "identities", safe(roomId));
}

export function hasIdentity(name: string, roomId: string): boolean {
  return keyFileHere(name, roomId) || isThere(sharedPath(name));
}

export function savedIdentityKey(name: string, roomId: string): string | null {
  try {
    const record: unknown = JSON.parse(readFileSync(keyPath(name, roomId), "utf8"));
    return record && typeof record === "object" && "pk" in record && typeof record.pk === "string" ? record.pk : null;
  } catch {
    return null;
  }
}

export interface SeatKey {
  roomId: string;
  pk: string;
}

interface Held {
  path: string;
  name: string;
  pk: string | null;
  key: object;
}

export interface Keys {
  names: string[];
  held: Held[];
  unread: string[];
}

const text = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

function heldAt(path: string): Held | null {
  try {
    const key: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!key || typeof key !== "object") return null;
    const name = "name" in key ? text(key.name) : null;
    return name ? { path, name, pk: "pk" in key ? text(key.pk) : null, key } : null;
  } catch {
    // Unreadable or torn: the caller counts it as somebody's key.
    return null;
  }
}

const isThere = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

function keysAt(dir: string): Keys {
  const keys: Keys = { names: [], held: [], unread: [] };
  if (!isThere(dir)) return keys;
  let files: string[];
  try {
    files = readdirSync(dir);
  } catch {
    // A folder that can't be listed may hold somebody's key.
    return { ...keys, unread: [dir] };
  }
  for (const f of files) {
    if (!f.endsWith(".json")) continue;
    const path = join(dir, f);
    const held = heldAt(path);
    if (held) keys.held.push(held);
    else if (isThere(path)) keys.unread.push(path);
  }
  keys.names = keys.held.map((k) => k.name);
  return keys;
}

export const keysIn = (roomId: string): Keys => keysAt(identityDir(roomId));

export const identitiesIn = (roomId: string): string[] => keysIn(roomId).names;

export const seatHere = (roomId: string): boolean => existsSync(identityDir(roomId)) && readdirSync(identityDir(roomId)).some((f) => f.endsWith(".json"));

export function identitiesNear(roomId: string): string[] {
  const shared = join(home(), "identities");
  const legacy = existsSync(shared)
    ? readdirSync(shared, { withFileTypes: true })
        .filter((f) => f.isFile() && f.name.endsWith(".json"))
        .map((f) => {
          try {
            return (JSON.parse(readFileSync(join(shared, f.name), "utf8")) as Identity).name;
          } catch {
            return null;
          }
        })
        .filter((n): n is string => !!n)
    : [];
  return [...new Set([...identitiesIn(roomId), ...legacy])];
}
