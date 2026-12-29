import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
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

export interface Keys {
  names: string[];
  unread: string[];
}

function nameIn(path: string): string | null {
  try {
    const key: unknown = JSON.parse(readFileSync(path, "utf8"));
    return key && typeof key === "object" && "name" in key && typeof key.name === "string" && key.name ? key.name : null;
  } catch {
    // Unreadable or torn: the caller counts it as somebody's key.
    return null;
  }
}

export function keysIn(roomId: string): Keys {
  const dir = identityDir(roomId);
  const keys: Keys = { names: [], unread: [] };
  if (!existsSync(dir)) return keys;
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".json")) continue;
    const path = join(dir, f);
    const name = nameIn(path);
    if (name) keys.names.push(name);
    else if (existsSync(path)) keys.unread.push(path);
  }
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

export function forgetIdentities(roomId: string): void {
  rmSync(identityDir(roomId), { recursive: true, force: true });
}
