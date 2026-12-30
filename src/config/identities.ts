import { existsSync, lstatSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { generateIdentity, withExchangeKey, type Identity } from "@kiwi/core/identity.ts";
import type { Config } from "./file.ts";
import { home, safe, writePrivate } from "./paths.ts";

const nobody: ReadonlySet<string> = new Set();

const sharedPath = (name: string): string => join(home(), "identities", `${safe(name)}.json`);

const keyPath = (name: string, roomId: string): string => join(identityDir(roomId), `${safe(name)}.json`);

export const keyFileHere = (name: string, roomId: string): boolean => isThere(keyPath(name, roomId));

const notTheirs = (path: string, name: string): Error => new Error(`${path} doesn't hold ${name}'s key, so it isn't used and nothing was changed`);

const mayBeAKey = (path: string): Error => new Error(`couldn't read ${path}, which may be somebody's key, so nothing was changed`);

function ownerKeys(cfg: Config): Set<string> {
  const aside: unknown = cfg.aside ?? {};
  if (typeof aside !== "object" || aside === null || Array.isArray(aside)) throw new Error("the channels set aside in config.json can't be read, so nothing was changed");
  const owns = (c: unknown): string[] => (c && typeof c === "object" && "ownerPk" in c && typeof c.ownerPk === "string" ? [c.ownerPk] : []);
  return new Set([...Object.values(cfg.channels), ...Object.values(aside)].flatMap(owns));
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

export const keyStill = (cfg: Config, name: string, seat: SeatKey): boolean => holds(name, seat, ownerKeys(cfg));

export const dropKey = (cfg: Config, name: string, seat: SeatKey): boolean => changeKey(name, seat.roomId, seat.pk, null, ownerKeys(cfg));

export const swapKey = (cfg: Config, seat: SeatKey, next: Identity): boolean => changeKey(next.name, seat.roomId, seat.pk, next, ownerKeys(cfg));

export function dropRoomKeys(cfg: Config, roomId: string, closedBy?: string): void {
  const { held, unread } = keysIn(roomId);
  if (unread[0]) throw mayBeAKey(unread[0]);
  const owners = ownerKeys(cfg);
  if (closedBy) owners.delete(closedBy);
  for (const k of held) {
    if (!k.pk) throw mayBeAKey(keyPath(k.name, roomId));
    if (owners.has(k.pk)) throw new Error(`${k.name}'s key owns a channel on this computer, so it stays and nothing was changed`);
  }
  rmSync(identityDir(roomId), { recursive: true, force: true });
}

function readKey(path: string, name: string): Identity {
  const stored = JSON.parse(readFileSync(path, "utf8")) as Identity;
  if (stored?.name !== name) throw notTheirs(path, name);
  return stored;
}

export const keyOfFile = (name: string, roomId: string): Identity => readKey(keyPath(name, roomId), name);

export async function loadIdentity(name: string, roomId: string): Promise<Identity> {
  if (keyFileHere(name, roomId)) {
    const stored = keyOfFile(name, roomId);
    const id = await withExchangeKey(stored);
    if (id !== stored) changeKey(name, roomId, stored.pk, id, nobody);
    return id;
  }
  const shared = sharedPath(name);
  const id = await (isThere(shared) ? withExchangeKey(readKey(shared, name)) : generateIdentity(name));
  saveIdentity(id, roomId);
  return id;
}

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
    return name ? { name, pk: "pk" in key ? text(key.pk) : null } : null;
  } catch {
    // Unreadable or torn: the caller counts it as somebody's key.
    return null;
  }
}

const isThere = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

export function keysIn(roomId: string): Keys {
  const dir = identityDir(roomId);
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
