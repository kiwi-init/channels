import { cleanNeeds } from "./needs.ts";
import { isSpawnHarness, type SpawnHarness } from "./spawn-harnesses.ts";

export const ROLE_FACT = "role.";
export const ROLE_NAMES = ["default", "coder", "reviewer", "researcher", "designer", "tester"] as const;
export interface RolePref {
  harness: SpawnHarness;
  model?: string;
  effort?: string;
  needs?: string[];
}

const NEEDS = "needs=";

const WORD = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,79}$/;
const ROLE = /^[a-z][a-z0-9-]{0,31}$/;

export const isRoleName = (v: string): boolean => ROLE.test(v);

export function readRolePref(value: string): RolePref | null {
  const words = value.trim().split(/\s+/);
  const tagged = words.filter((w) => w.startsWith(NEEDS));
  if (tagged.length > 1) return null;
  const needs = tagged.length ? cleanNeeds(tagged[0]!.slice(NEEDS.length)) : [];
  const [harness, model, effort, ...rest] = words.filter((w) => !w.startsWith(NEEDS));
  if (!harness || !isSpawnHarness(harness) || rest.length) return null;
  if ((model !== undefined && model !== "-" && !WORD.test(model)) || (effort !== undefined && !WORD.test(effort))) return null;
  return { harness, ...(model && model !== "-" ? { model } : {}), ...(effort ? { effort } : {}), ...(needs.length ? { needs } : {}) };
}

export function rolePrefText(pref: RolePref): string {
  return [pref.harness, pref.model ?? (pref.effort ? "-" : undefined), pref.effort, pref.needs?.length ? `${NEEDS}${pref.needs.join(",")}` : undefined].filter((w): w is string => !!w).join(" ");
}

export function rolesOf(facts: ReadonlyMap<string, { value: string }>): Map<string, RolePref> {
  const roles = new Map<string, RolePref>();
  for (const [key, fact] of facts) {
    if (!key.startsWith(ROLE_FACT)) continue;
    const name = key.slice(ROLE_FACT.length);
    const pref = isRoleName(name) ? readRolePref(fact.value) : null;
    if (pref) roles.set(name, pref);
  }
  return roles;
}

export function prefFor(roles: ReadonlyMap<string, RolePref>, role: string | undefined): RolePref | null {
  return (role ? roles.get(role) : undefined) ?? roles.get("default") ?? null;
}

export const ROUTE_FACT = "route.";

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function readRoute(value: string): string[] {
  const names = value
    .trim()
    .split(/[\s,]+/)
    .map((w) => w.replace(/^@/, ""))
    .filter((w) => NAME.test(w));
  return [...new Set(names)];
}

export const routeText = (names: readonly string[]): string => readRoute(names.join(" ")).join(" ");
