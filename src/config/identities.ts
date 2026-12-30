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

interface Owners {
  here: ReadonlySet<string>;
  away: ReadonlySet<string>;
}

const entries = (cfg: Config, closed?: string): unknown[] => {
  const aside: unknown = cfg.aside ?? {};
  if (typeof aside !== "object" || aside === null || Array.isArray(aside)) throw new Error("the channels set aside in config.json can't be read, so nothing was changed");
  const open = Object.entries(cfg.channels).flatMap(([alias, c]) => (alias === closed ? [] : [c]));
  return [...open, ...Object.values(aside)];
};

const owned = (c: unknown): { pk: string; roomId: string | null } | null =>
  c && typeof c === "object" && "ownerPk" in c && typeof c.ownerPk === "string" ? { pk: c.ownerPk, roomId: "roomId" in c && typeof c.roomId === "string" ? c.roomId : null } : null;

const ownedIn = (cfg: Config, closed?: string) => entries(cfg, closed).flatMap((c) => owned(c) ?? []);

const sameRoom = (a: string | null, b: string): boolean => a !== null && identityDir(a) === identityDir(b);

const fits = (k: Held): boolean => basename(k.path) === `${safe(k.name)}.json`;

const hasCopy = (roomId: string, pk: string): boolean => [identityDir(roomId), join(home(), "identities")].some((dir) => keysAt(dir).held.some((k) => k.pk === pk && fits(k)));

function ownersFor(cfg: Config, roomId: string, closed?: string): Owners {
  const all = ownedIn(cfg, closed);
  const here = all.filter((o) => sameRoom(o.roomId, roomId));
  const away = all.filter((o) => !here.includes(o) && (o.roomId === null || !hasCopy(o.roomId, o.pk)));
  return { here: new Set(here.map((o) => o.pk)), away: new Set(away.map((o) => o.pk)) };
}

const ownerKeys = (cfg: Config, roomId: string): ReadonlySet<string> => {
  const { here, away } = ownersFor(cfg, roomId);
  return new Set([...here, ...away]);
};

export const isOwners = (cfg: Config, seat: SeatKey): boolean => ownerKeys(cfg, seat.roomId).has(seat.pk);

export function keyAfter(cfg: Config, name: string, seat: SeatKey): string | null {
  if (ownedIn(cfg).some((o) => o.pk === seat.pk && !sameRoom(o.roomId, seat.roomId))) return "stays on this computer, because another channel uses it";
  const shared = sharedPath(name);
  return heldAt(shared)?.pk === seat.pk ? `stays in ${shared}, because other channels may use it` : null;
}

function holds(name: string, seat: SeatKey, owners: ReadonlySet<string>): boolean {
  const path = keyPath(name, seat.roomId);
  if (!isThere(path)) return false;
  const held = heldAt(path);
  if (!held?.pk) throw mayBeAKey(path);
  if (held.pk !== seat.pk) throw new Error(`${name}'s key in this channel is no longer the one it was when this began, so nothing was changed`);
  if (held.name !== name) throw notTheirs(path, name);
  if (owners.has(held.pk)) throw new Error(`${name}'s key owns a channel on this computer, so it stays and nothing was changed`);
  return true;
}

function changeKey(name: string, roomId: string, was: string | null, next: Identity | null, owners: ReadonlySet<string>): boolean {
  const path = keyPath(name, roomId);
  if (was === null && isThere(path)) throw new Error(`this computer already has a key named ${name} in this channel`);
  const found = was !== null && holds(name, { roomId, pk: was }, next?.pk === was ? nobody : owners);
  if (next) writePrivate(path, JSON.stringify(next, null, 2) + "\n");
  else if (found) rmSync(path);
  return found;
}

export const keyStill = (cfg: Config, name: string, seat: SeatKey): boolean => holds(name, seat, ownerKeys(cfg, seat.roomId));

export const keyHeld = (name: string, seat: SeatKey): boolean => holds(name, seat, nobody);

export const keysFit = (roomId: string): boolean => keysIn(roomId).held.every(fits);

export const dropKey = (cfg: Config, name: string, seat: SeatKey): boolean => changeKey(name, seat.roomId, seat.pk, null, ownerKeys(cfg, seat.roomId));

export const swapKey = (cfg: Config, seat: SeatKey, next: Identity): boolean => changeKey(next.name, seat.roomId, seat.pk, next, ownerKeys(cfg, seat.roomId));

export function letGo(cfg: Config, name: string, seat: SeatKey): void {
  const { here, away } = ownersFor(cfg, seat.roomId);
  if (away.has(seat.pk) && !here.has(seat.pk)) holds(name, seat, nobody);
  else changeKey(name, seat.roomId, seat.pk, null, here);
}

export function dropRoomKeys(cfg: Config, roomId: string, closed?: string): void {
  const { held, unread } = keysIn(roomId);
  if (unread[0]) throw mayBeAKey(unread[0]);
  const { here, away } = ownersFor(cfg, roomId, closed);
  const checked = held.map((k) => {
    const { name, pk, path } = k;
    if (!fits(k)) throw notTheirs(path, basename(path, ".json"));
    if (!pk) throw mayBeAKey(path);
    holds(name, { roomId, pk }, here);
    return { name, pk };
  });
  for (const { name, pk } of checked) if (!away.has(pk)) changeKey(name, roomId, pk, null, here);
  try {
    rmdirSync(identityDir(roomId));
  } catch {
    // Something other than a key is in the folder, or there is no folder: either way every key that may go is gone.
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
    if (id !== stored) lockedConfig(() => changeKey(name, roomId, stored.pk, id, nobody));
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
  changeKey(id.name, roomId, null, id, nobody);
}

export function identityDir(roomId: string): string {
  return join(home(), "identities", safe(roomId));
}

export function hasIdentity(name: string, roomId: string): boolean {
  return keyFileHere(name, roomId) || existsSync(sharedPath(name));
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
    return name ? { path, name, pk: "pk" in key ? text(key.pk) : null } : null;
  } catch {
    // Unreadable or torn: the caller counts it as somebody's key.
    return null;
  }
}

const isThere = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

function keysAt(dir: string): Keys {
  const keys: Keys = { names: [], held: [], unread: [] };
  if (!existsSync(dir)) return keys;
  for (const f of readdirSync(dir)) {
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
