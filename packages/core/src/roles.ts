import { cleanNeeds } from "./needs.ts";
import { isSpawnHarness, type SpawnHarness } from "./spawn-harnesses.ts";

export const ROLE_FACT = "role.";
export const ROLE_NAMES = ["default", "coder", "reviewer", "researcher", "designer", "tester"] as const;
export interface RoleModel {
  harness: SpawnHarness;
  model?: string;
  effort?: string;
  priority?: number;
  max?: number;
}
export interface RolePref extends RoleModel {
  needs?: string[];
  more?: RoleModel[];
}

const NEEDS = "needs=";
const PRIORITY = "p=";
const MAX = "max=";
const MAX_CAP = 99;
const SPLIT = "|";
const MAX_PRIORITY = 99;

const WORD = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,79}$/;
const ROLE = /^[a-z][a-z0-9-]{0,31}$/;

export const isRoleName = (v: string): boolean => ROLE.test(v);

function numberAfter(words: readonly string[], tag: string, top: number): number | null | undefined {
  const tagged = words.filter((w) => w.startsWith(tag));
  if (!tagged.length) return undefined;
  if (tagged.length > 1) return null;
  const n = Number(tagged[0]!.slice(tag.length));
  return Number.isInteger(n) && n >= 1 && n <= top ? n : null;
}

function readModel(words: string[]): RoleModel | null {
  const priority = numberAfter(words, PRIORITY, MAX_PRIORITY);
  const max = numberAfter(words, MAX, MAX_CAP);
  if (priority === null || max === null) return null;
  const [harness, model, effort, ...rest] = words.filter((w) => !w.startsWith(PRIORITY) && !w.startsWith(MAX));
  if (!harness || !isSpawnHarness(harness) || rest.length) return null;
  if ((model !== undefined && model !== "-" && !WORD.test(model)) || (effort !== undefined && !WORD.test(effort))) return null;
  return {
    harness,
    ...(model && model !== "-" ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(priority && priority !== 1 ? { priority } : {}),
    ...(max ? { max } : {}),
  };
}

export function readRolePref(value: string): RolePref | null {
  const words = value.trim().split(/\s+/);
  const tagged = words.filter((w) => w.startsWith(NEEDS));
  if (tagged.length > 1) return null;
  const needs = tagged.length ? cleanNeeds(tagged[0]!.slice(NEEDS.length)) : [];
  const parts = words
    .filter((w) => !w.startsWith(NEEDS))
    .join(" ")
    .split(SPLIT)
    .map((part) => part.trim().split(/\s+/).filter(Boolean));
  const models = parts.map(readModel);
  if (models.some((m) => m === null)) return null;
  const [first, ...more] = models as RoleModel[];
  if (!first) return null;
  return { ...first, ...(needs.length ? { needs } : {}), ...(more.length ? { more } : {}) };
}

const modelText = (m: RoleModel): string =>
  [m.harness, m.model ?? (m.effort ? "-" : undefined), m.effort, m.priority && m.priority !== 1 ? `${PRIORITY}${m.priority}` : undefined, m.max ? `${MAX}${m.max}` : undefined]
    .filter((w): w is string => !!w)
    .join(" ");

export function rolePrefText(pref: RolePref): string {
  const head = [modelText(pref), pref.needs?.length ? `${NEEDS}${pref.needs.join(",")}` : undefined].filter((w): w is string => !!w).join(" ");
  return [head, ...(pref.more ?? []).map(modelText)].join(` ${SPLIT} `);
}

const bare = (m: RoleModel): RoleModel => ({
  harness: m.harness,
  ...(m.model ? { model: m.model } : {}),
  ...(m.effort ? { effort: m.effort } : {}),
  ...(m.priority && m.priority !== 1 ? { priority: m.priority } : {}),
  ...(m.max ? { max: m.max } : {}),
});

export const roleModels = (pref: RolePref): RoleModel[] => [bare(pref), ...(pref.more ?? []).map(bare)];

export function withModels(models: readonly RoleModel[], needs?: readonly string[]): RolePref | null {
  const [first, ...more] = models.map(bare);
  if (!first) return null;
  return { ...first, ...(needs?.length ? { needs: [...needs] } : {}), ...(more.length ? { more } : {}) };
}

export const priorityOf = (m: RoleModel): number => m.priority ?? 1;

export const isFull = (m: RoleModel, load: number): boolean => m.max !== undefined && load >= m.max;

export function ranked(models: readonly RoleModel[], usable: (m: RoleModel) => boolean, load: (m: RoleModel) => number): RoleModel[] {
  return models
    .map((m, i) => ({ m, i, n: load(m) }))
    .filter((x) => usable(x.m) && !isFull(x.m, x.n))
    .sort((a, b) => priorityOf(a.m) - priorityOf(b.m) || a.n - b.n || a.i - b.i)
    .map((x) => x.m);
}

export function balanced(models: readonly RoleModel[], usable: (m: RoleModel) => boolean, load: (m: RoleModel) => number): RoleModel | null {
  return ranked(models, usable, load)[0] ?? null;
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

export const AREA_FACT = "areas.";

const AREA = /^[A-Za-z0-9._@+-][A-Za-z0-9._@+/-]{0,119}$/;

export function readAreas(value: string): string[] {
  const out = value
    .trim()
    .split(/[\s,]+/)
    .map((w) => w.replace(/^\.\//, "").replace(/\/+$/, ""))
    .filter((w) => AREA.test(w) && !w.split("/").includes(".."));
  return [...new Set(out)];
}

export const areasText = (areas: readonly string[]): string => readAreas(areas.join(" ")).join(" ");

export function areasOfRoles(facts: ReadonlyMap<string, { value: string }>): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [key, f] of facts) {
    if (!key.startsWith(AREA_FACT)) continue;
    const role = key.slice(AREA_FACT.length);
    const areas = isRoleName(role) ? readAreas(f.value) : [];
    if (areas.length) out.set(role, areas);
  }
  return out;
}

const within = (path: string, area: string) => path === area || path.startsWith(`${area}/`) || area.startsWith(`${path}/`);

export function roleForAreas(areasByRole: ReadonlyMap<string, readonly string[]>, touched: readonly string[]): { role: string; areas: string[] } | null {
  let best: { role: string; areas: string[]; depth: number } | null = null;
  for (const [role, areas] of areasByRole) {
    const hit = areas.filter((a) => touched.some((t) => within(t, a)));
    if (!hit.length) continue;
    const depth = Math.max(...hit.map((a) => a.split("/").length)) * 100 + hit.length;
    if (!best || depth > best.depth || (depth === best.depth && role < best.role)) best = { role, areas: hit, depth };
  }
  return best ? { role: best.role, areas: best.areas } : null;
}

export interface RoutingLineError {
  line: number;
  why: string;
}

export function routingText(facts: ReadonlyMap<string, { value: string }>): string {
  const names = new Set<string>();
  for (const key of facts.keys()) for (const prefix of [ROLE_FACT, ROUTE_FACT, AREA_FACT]) if (key.startsWith(prefix) && isRoleName(key.slice(prefix.length))) names.add(key.slice(prefix.length));
  const order = [...names].sort((a, b) => Number(b === "default") - Number(a === "default") || a.localeCompare(b));
  const lines: string[] = [];
  for (const name of order) {
    const pref = facts.get(`${ROLE_FACT}${name}`);
    const route = readRoute(facts.get(`${ROUTE_FACT}${name}`)?.value ?? "");
    const areas = readAreas(facts.get(`${AREA_FACT}${name}`)?.value ?? "");
    if (pref && readRolePref(pref.value)) lines.push(`${name}: ${rolePrefText(readRolePref(pref.value)!)}`);
    if (route.length) lines.push(`${name} first: ${route.map((n) => `@${n}`).join(" ")}`);
    if (areas.length) lines.push(`${name} areas: ${areas.join(" ")}`);
  }
  return lines.join("\n");
}

const LINE = /^([a-z][a-z0-9-]{0,31})(?:\s+(first|areas))?\s*:\s*(.*)$/;

export function readRoutingText(text: string): { facts: Map<string, string>; errors: RoutingLineError[] } {
  const facts = new Map<string, string>();
  const errors: RoutingLineError[] = [];
  text.split("\n").forEach((raw, i) => {
    const line = raw.replace(/#.*$/, "").trim();
    if (!line) return;
    const m = LINE.exec(line);
    if (!m) return errors.push({ line: i + 1, why: "write it as ROLE: models, ROLE first: @agents or ROLE areas: paths" });
    const [, name, kind, rest] = m as unknown as [string, string, string | undefined, string];
    const key = `${kind === "first" ? ROUTE_FACT : kind === "areas" ? AREA_FACT : ROLE_FACT}${name}`;
    if (facts.has(key)) return errors.push({ line: i + 1, why: `${name}${kind ? ` ${kind}` : ""} is set twice` });
    if (kind === "first") {
      const names = readRoute(rest);
      if (!names.length) return errors.push({ line: i + 1, why: "name at least one agent, like @sumi" });
      return void facts.set(key, routeText(names));
    }
    if (kind === "areas") {
      const areas = readAreas(rest);
      if (!areas.length) return errors.push({ line: i + 1, why: "name at least one folder, like src/relay" });
      return void facts.set(key, areasText(areas));
    }
    const pref = readRolePref(rest);
    if (!pref) return errors.push({ line: i + 1, why: "models are HARNESS [MODEL] [EFFORT] [p=N] [max=N], split by |, like claude opus high | codex gpt-6 p=2" });
    facts.set(key, rolePrefText(pref));
  });
  return { facts, errors };
}

const isRoutingKey = (key: string): boolean => [ROLE_FACT, ROUTE_FACT, AREA_FACT].some((p) => key.startsWith(p) && isRoleName(key.slice(p.length)));

export function routingChanges(was: ReadonlyMap<string, { value: string }>, next: ReadonlyMap<string, string>): { set: [string, string][]; clear: string[] } {
  const set: [string, string][] = [];
  for (const [k, v] of next) if (was.get(k)?.value !== v) set.push([k, v]);
  const clear = [...was.keys()].filter((k) => isRoutingKey(k) && !next.has(k));
  return { set, clear };
}
