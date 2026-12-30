import { existsSync, lstatSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { generateIdentity, withExchangeKey, type Identity } from "@kiwi/core/identity.ts";
import { home, safe, writePrivate } from "./paths.ts";

export async function loadIdentity(name: string, roomId: string): Promise<Identity> {
  const path = join(identityDir(roomId), `${safe(name)}.json`);
  const legacy = join(home(), "identities", `${safe(name)}.json`);
  if (!existsSync(path) && existsSync(legacy)) {
    writePrivate(path, readFileSync(legacy, "utf8"));
    rmSync(legacy, { force: true });
  }
  if (existsSync(path)) {
    const stored = JSON.parse(readFileSync(path, "utf8")) as Identity;
    const id = await withExchangeKey(stored);
    if (id !== stored) writePrivate(path, JSON.stringify(id, null, 2) + "\n");
    return id;
  }
  const id = await generateIdentity(name);
  writePrivate(path, JSON.stringify(id, null, 2) + "\n");
  return id;
}

export function saveIdentity(id: Identity, roomId: string): void {
  const path = join(identityDir(roomId), `${safe(id.name)}.json`);
  if (existsSync(path)) throw new Error(`this computer already has a key named ${id.name} in this channel`);
  writePrivate(path, JSON.stringify(id, null, 2) + "\n");
}

export function identityDir(roomId: string): string {
  return join(home(), "identities", safe(roomId));
}

export function hasIdentity(name: string, roomId: string): boolean {
  return existsSync(join(identityDir(roomId), `${safe(name)}.json`)) || existsSync(join(home(), "identities", `${safe(name)}.json`));
}

export function savedIdentityKey(name: string, roomId: string): string | null {
  try {
    const record: unknown = JSON.parse(readFileSync(join(identityDir(roomId), `${safe(name)}.json`), "utf8"));
    return record && typeof record === "object" && "pk" in record && typeof record.pk === "string" ? record.pk : null;
  } catch {
    return null;
  }
}

export function forgetIdentity(name: string, roomId: string): void {
  rmSync(join(identityDir(roomId), `${safe(name)}.json`), { force: true });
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

export function heldStill(name: string, seat: SeatKey, alias: string): string | null {
  const path = join(identityDir(seat.roomId), `${safe(name)}.json`);
  if (!isThere(path)) return null;
  const pk = heldAt(path)?.pk;
  if (!pk) throw new Error(`couldn't read ${path}, which may be somebody's key, so nothing was forgotten`);
  if (pk !== seat.pk) throw new Error(`${name}'s key in "${alias}" is no longer the one it was when this began, so nothing was forgotten`);
  return path;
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

export function forgetIdentities(roomId: string): void {
  rmSync(identityDir(roomId), { recursive: true, force: true });
}
