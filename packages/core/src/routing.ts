import type { Frozen } from "./state/types.ts";
import { fits } from "./needs.ts";
import { MAX_AREAS, type TaskState } from "./protocol.ts";
import { isPerson, type ChannelState, type Task } from "./state.ts";

export type Why =
  | { kind: "worked"; task: number }
  | { kind: "from"; task: number }
  | { kind: "follow-up"; task: number }
  | { kind: "sibling"; task: number; parent: number }
  | { kind: "grand"; task: number; parent: number }
  | { kind: "areas"; task: number; areas: string[] };

export type Reason = Why & { warm: boolean };

export interface Candidate {
  name: string;
  score: number;
  queue: number;
  whys: Reason[];
  warm: boolean;
}

export const BUSY_QUEUE = 3;
const WARM = 4;

const OPEN_STATES = new Set<TaskState>(["todo", "doing", "review"]);

function kin(state: ChannelState, t: Frozen<Task>): Frozen<{ task: Task; why: Why; weight: number }[]> {
  const out: { task: Frozen<Task>; why: Why; weight: number }[] = [];
  const parent = t.from === undefined ? undefined : state.tasks.get(t.from);
  if (parent) out.push({ task: parent, why: { kind: "from", task: parent.id }, weight: 3 });
  for (const x of state.tasks.values()) {
    if (x.id === t.id) continue;
    if (x.from === t.id) out.push({ task: x, why: { kind: "follow-up", task: x.id }, weight: 3 });
    else if (parent && x.from === parent.id) out.push({ task: x, why: { kind: "sibling", task: x.id, parent: parent.id }, weight: 2 });
  }
  const grand = parent?.from === undefined ? undefined : state.tasks.get(parent.from);
  if (parent && grand && grand.id !== t.id) out.push({ task: grand, why: { kind: "grand", task: grand.id, parent: parent.id }, weight: 1 });
  return out;
}

const touched = (t: Frozen<Task>, name: string) => t.owner === name || t.workedBy.includes(name) || t.touched?.[name] !== undefined;

const AREA_DEPTH = 3;
const RECENT_WORK = 10;
const PATH_IN_TEXT = /(?:^|[\s`(])((?:[\w.@+-]+\/)+[\w.@+-]+)/g;

export function areasOf(files: readonly string[]): string[] {
  const count = new Map<string, number>();
  for (const f of files) {
    const dirs = f.split("/").slice(0, -1);
    if (!dirs.length || dirs.some((d) => d === "." || d === ".." || !d)) continue;
    const area = dirs.slice(0, AREA_DEPTH).join("/");
    count.set(area, (count.get(area) ?? 0) + 1);
  }
  return [...count]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, MAX_AREAS)
    .map(([a]) => a);
}

export function taskAreas(state: ChannelState, t: Frozen<Task>): readonly string[] {
  if (t.areas?.length) return t.areas;
  const parent = t.from === undefined ? undefined : state.tasks.get(t.from);
  if (parent?.areas?.length) return parent.areas;
  const named = [...`${t.title}\n${t.detail ?? ""}`.matchAll(PATH_IN_TEXT)].map((m) => m[1]!.replace(/[.,:;)]+$/, ""));
  return areasOf(named.map((p) => (/\.[\w]+$/.test(p) ? p : `${p}/x`)));
}

const overlaps = (a: string, b: string) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);

function sharedAreas(want: readonly string[], have: readonly string[]): string[] {
  return want.filter((w) => have.some((h) => overlaps(w, h)));
}

export function taskCandidates(state: ChannelState, id: number): Frozen<Candidate[]> {
  const t = state.tasks.get(id);
  if (!t) return [];
  const family = kin(state, t);
  const want = taskAreas(state, t);
  const needs = t.needs ?? [];
  return [...state.members.values()]
    .filter((m) => m.active && !isPerson(m) && (!needs.length || fits(m.card, needs).ok))
    .map((m) => {
      const hits: { task: Frozen<Task>; why: Frozen<Why>; weight: number }[] = [];
      if (touched(t, m.name)) hits.push({ task: t, why: { kind: "worked", task: t.id }, weight: 4 });
      for (const k of family) if (touched(k.task, m.name)) hits.push({ task: k.task, why: k.why, weight: k.weight });
      const best = want.length
        ? [...state.tasks.values()]
            .filter((x) => x.id !== t.id && x.areas?.length && touched(x, m.name))
            .sort((a, b) => b.updatedAt - a.updatedAt)
            .slice(0, RECENT_WORK)
            .map((x) => ({ x, shared: sharedAreas(want, x.areas!) }))
            .sort((a, b) => b.shared.length - a.shared.length)[0]
        : undefined;
      if (best?.shared.length) hits.push({ task: best.x, why: { kind: "areas", task: best.x.id, areas: best.shared.slice(0, 2) }, weight: 2 });
      const fresh = m.card?.fresh;
      const isWarm = (x: Frozen<Task>) => fresh !== undefined && (x.touched?.[m.name] ?? 0) >= fresh;
      const warmHit = hits.some((h) => isWarm(h.task));
      const score = hits.reduce((n, h) => n + h.weight, 0) + (warmHit ? WARM : 0);
      const whys = hits.map((h): Frozen<Reason> => ({ ...h.why, warm: isWarm(h.task) }));
      const queue = [...state.tasks.values()].filter((x) => x.id !== t.id && x.owner === m.name && OPEN_STATES.has(x.state)).length;
      return { name: m.name, score, queue, whys, warm: warmHit };
    })
    .sort((a, b) => b.score - a.score || a.queue - b.queue || a.name.localeCompare(b.name));
}

export function pickFor(candidates: Frozen<readonly Candidate[]>): Frozen<Candidate | null> {
  return candidates.find((c) => c.score > 0 && c.queue < BUSY_QUEUE) ?? null;
}
