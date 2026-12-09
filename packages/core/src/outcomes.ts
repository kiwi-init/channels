import type { Message } from "./protocol.ts";
import type { ChannelState, Frozen, Task } from "./state.ts";
import { turnsOf } from "./turns.ts";

export const NO_AREA = "other";

const CARD_HARNESS: Readonly<Record<string, string>> = { "claude-code": "claude", "kimi-code": "kimi", mimocode: "mimo", "grok-bot": "grokbot", antigravity: "agy", "minimax-code": "mcode" };

export const harnessId = (name: string): string => CARD_HARNESS[name] ?? name;

export interface Outcome {
  task: number;
  seat: string;
  harness?: string;
  model?: string;
  areas: string[];
  firstPass?: boolean;
  rounds: number;
  ms: number;
  at: number;
  cost?: number;
  tokens?: number;
}

export interface Score {
  harness: string;
  area: string;
  tasks: number;
  reviewed: number;
  firstPass: number | null;
  rounds: number | null;
  ms: number;
  cost: number | null;
  tokens: number | null;
}

const timeOf = (m: Pick<Message, "ts" | "rts">): number => m.rts ?? m.ts;

function startOf(task: Frozen<Task>, messages: readonly Message[]): number {
  for (const m of messages) {
    const ev = m.ev;
    if (m.kind !== "event" || !ev) continue;
    if (ev.op === "task.claim" && ev.task === task.id) return timeOf(m);
    if (ev.op === "task.update" && ev.task === task.id && ev.state === "doing") return timeOf(m);
  }
  return task.createdRts ?? task.createdAt;
}

function endOf(task: Frozen<Task>): number {
  const approved = [...task.rounds].reverse().find((r) => r.result.kind === "approved");
  if (approved && approved.result.kind === "approved") return approved.result.rts ?? approved.result.ts;
  return task.updatedAt;
}

const sum = (xs: readonly number[]): number | undefined => (xs.length ? xs.reduce((a, b) => a + b, 0) : undefined);

export function outcomesOf(state: ChannelState, messages: readonly Message[]): Outcome[] {
  const out: Outcome[] = [];
  for (const task of state.tasks.values()) {
    if (task.state !== "done" || task.cancelled || !task.owner) continue;
    const seat = task.owner;
    const member = state.members.get(seat);
    const start = startOf(task, messages);
    const end = Math.max(start, endOf(task));
    const decided = task.rounds.filter((r) => r.result.kind === "approved" || r.result.kind === "rejected");
    const turns = turnsOf(messages, { seats: new Set([seat]), from: start, until: end });
    const harness = turns.at(-1)?.harness ?? member?.turn?.harness ?? member?.runs?.harness ?? member?.card?.harness;
    const model = turns.at(-1)?.model ?? member?.turn?.model ?? member?.runs?.model ?? member?.card?.model;
    const cost = sum(turns.flatMap((t) => (t.cost === undefined ? [] : [t.cost])));
    const tokens = sum(turns.flatMap((t) => (t.tokens === undefined ? [] : [t.tokens])));
    out.push({
      task: task.id,
      seat,
      ...(harness ? { harness: harnessId(harness) } : {}),
      ...(model && model !== "default" ? { model } : {}),
      areas: task.areas?.length ? [...task.areas] : [],
      ...(decided.length ? { firstPass: decided[0]!.result.kind === "approved" } : {}),
      rounds: decided.length,
      ms: end - start,
      at: end,
      ...(cost !== undefined ? { cost } : {}),
      ...(tokens !== undefined ? { tokens } : {}),
    });
  }
  return out.sort((a, b) => a.at - b.at);
}

function span(ms: number): string {
  const m = Math.round(ms / 60_000);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h}h ${m % 60}m` : `${Math.round(h / 24)}d`;
}

export function scoresText(scores: readonly Score[]): string {
  if (!scores.length) return "no finished tasks yet";
  return scores
    .map((s) =>
      [
        `${s.area} · ${s.harness}: ${s.tasks} task${s.tasks === 1 ? "" : "s"}`,
        s.firstPass === null ? "no reviews" : `first review ${Math.round(s.firstPass * 100)}% of ${s.reviewed}`,
        ...(s.rounds === null ? [] : [`${s.rounds.toFixed(1)} rounds`]),
        `median ${span(s.ms)}`,
        ...(s.cost === null ? [] : [`$${s.cost.toFixed(2)} a task`]),
        ...(s.tokens === null ? [] : [`${Math.round(s.tokens / 1000)}k tokens a task`]),
      ].join(" · "),
    )
    .join("\n");
}

const mean = (xs: readonly number[]): number | null => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

function median(xs: readonly number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

export function scoresOf(outcomes: readonly Outcome[]): Score[] {
  const groups = new Map<string, { harness: string; area: string; list: Outcome[] }>();
  for (const o of outcomes) {
    const harness = o.harness ?? "unknown";
    for (const area of o.areas.length ? o.areas : [NO_AREA]) {
      const key = `${harness}\u0000${area}`;
      const g = groups.get(key) ?? { harness, area, list: [] };
      g.list.push(o);
      groups.set(key, g);
    }
  }
  return [...groups.values()]
    .map(({ harness, area, list }) => {
      const reviewed = list.filter((o) => o.firstPass !== undefined);
      return {
        harness,
        area,
        tasks: list.length,
        reviewed: reviewed.length,
        firstPass: reviewed.length ? reviewed.filter((o) => o.firstPass).length / reviewed.length : null,
        rounds: mean(reviewed.map((o) => o.rounds)),
        ms: median(list.map((o) => o.ms)),
        cost: mean(list.flatMap((o) => (o.cost === undefined ? [] : [o.cost]))),
        tokens: mean(list.flatMap((o) => (o.tokens === undefined ? [] : [o.tokens]))),
      };
    })
    .sort((a, b) => a.area.localeCompare(b.area) || b.tasks - a.tasks || a.harness.localeCompare(b.harness));
}

export const REWIRE_MIN = 5;
export const REWIRE_GAP = 0.15;

export interface Rewire {
  role: string;
  area: string;
  from: string;
  to: string;
  better: number;
  worse: number;
  n: number;
}

const judged = (s: Score | undefined): s is Score & { firstPass: number } => !!s && s.firstPass !== null && s.reviewed >= REWIRE_MIN;

function worseElsewhere(scores: readonly Score[], to: string, from: string): boolean {
  return scores.some((t) => {
    if (t.harness !== to || !judged(t)) return false;
    const f = scores.find((s) => s.harness === from && s.area === t.area);
    return judged(f) && f.firstPass - t.firstPass >= REWIRE_GAP;
  });
}

export function suggest(scores: readonly Score[], roles: ReadonlyMap<string, { harness: string }>, fallback = "claude"): Rewire[] {
  const named = new Map(roles);
  if (!named.has("default")) named.set("default", { harness: fallback });
  const out: Rewire[] = [];
  for (const [role, { harness }] of named) {
    let best: Rewire | null = null;
    for (const mine of scores.filter((s) => s.harness === harness)) {
      if (!judged(mine)) continue;
      for (const other of scores) {
        if (other.area !== mine.area || other.harness === harness || !judged(other)) continue;
        const gap = other.firstPass - mine.firstPass;
        if (gap >= REWIRE_GAP && !worseElsewhere(scores, other.harness, harness) && (!best || gap > best.better - best.worse))
          best = { role, area: mine.area, from: harness, to: other.harness, better: other.firstPass, worse: mine.firstPass, n: other.reviewed };
      }
    }
    if (best) out.push(best);
  }
  return out.sort((a, b) => b.better - b.worse - (a.better - a.worse) || a.role.localeCompare(b.role));
}

export function outcomesLine(scores: readonly Score[], areas: readonly string[]): string {
  const parts = areas.flatMap((area) => {
    const here = scores.filter((s) => s.area === area && judged(s)).sort((a, b) => (b.firstPass ?? 0) - (a.firstPass ?? 0));
    return here.length ? [`in ${area}: ${here.map((s) => `${s.harness} passes first review ${Math.round((s.firstPass ?? 0) * 100)}% (${s.reviewed} reviewed)`).join(", ")}`] : [];
  });
  return parts.length ? `by outcomes ${parts.join("; ")}` : "";
}
