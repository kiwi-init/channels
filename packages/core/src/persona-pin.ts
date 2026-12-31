import { personaOf, type Persona, type Personality } from "./personality.ts";
import type { Pin } from "./pin.ts";

async function personaHash(p: Persona): Promise<string> {
  const canon = JSON.stringify([p.name, p.role, p.capabilities, p.areas, p.instructions]);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canon)));
  return [...digest.slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function pinOf(p: Personality): Promise<Pin> {
  return { id: p.id, name: p.name, hash: await personaHash(personaOf(p)) };
}

export async function pinned(pin: Pick<Pin, "id" | "hash">, options: readonly Personality[]): Promise<Persona | null> {
  const o = options.find((x) => x.id === pin.id);
  if (!o) return null;
  const p = personaOf(o);
  return (await personaHash(p)) === pin.hash ? p : null;
}
