import type { ChannelState, Frozen, Task } from "./state/types.ts";
import type { MergeMethod } from "./protocol.ts";
import { agentStates, unplacedTasks } from "./agent-state.ts";
import { moverOf } from "./mover.ts";
import { checksOf } from "./prs.ts";
import { rulesOf as repoRules, type GithubPr } from "./state.ts";
import { linkedPr } from "./stage.ts";
import { taskCandidates } from "./routing.ts";
import { currentStep } from "./steps.ts";
import { taskId } from "./state/tasks.ts";

const FLOW_NOTE = "flow";

export interface FlowRules {
  mode: "off" | "dry" | "on";
  place: boolean;
  limit: number;
  land: boolean;
  gates: string[];
  escalateMs: number;
}

const DEFAULTS: FlowRules = { mode: "off", place: false, limit: 1, land: false, gates: [], escalateMs: 60 * 60_000 };
const GATE_NAME = /^[a-z0-9][a-z0-9._-]{0,39}$/;
const MINUTE = 60_000;
const MAX_LIMIT = 10;

export type FlowAction =
  | { kind: "place"; task: number; to: string; why: string }
  | { kind: "land"; task: number; repo: string; number: number; head: string; method: MergeMethod; why: string }
  | { kind: "held"; task: number; repo: string; number: number; why: string }
  | { kind: "escalate"; task: number; key: string; why: string };

type Parsed = { rules: FlowRules; by: string } | { error: string };

export function parseRules(text: string): FlowRules | string {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    // Not JSON: the owner's note is read as rules only when it parses.
    return "the flow note isn't JSON";
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "the flow note is a JSON object";
  const r = raw as Record<string, unknown>;
  const mode = r.mode ?? DEFAULTS.mode;
  if (mode !== "off" && mode !== "dry" && mode !== "on") return 'mode is "off", "dry" or "on"';
  const limit = r.limit ?? DEFAULTS.limit;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) return `limit is a whole number from 1 to ${MAX_LIMIT}`;
  const gates = r.gates ?? [];
  if (!Array.isArray(gates) || !gates.every((g) => typeof g === "string" && GATE_NAME.test(g))) return "gates is a list of gate names";
  const escalate = r.escalate ?? DEFAULTS.escalateMs / MINUTE;
  if (typeof escalate !== "number" || escalate < 5) return "escalate is minutes, 5 or more";
  for (const k of ["place", "land"] as const) if (r[k] !== undefined && typeof r[k] !== "boolean") return `${k} is true or false`;
  return { mode, place: r.place === true, limit, land: r.land === true, gates: gates as string[], escalateMs: escalate * MINUTE };
}

export function rulesOf(state: Pick<ChannelState, "facts" | "members">): Parsed {
  const fact = state.facts.get(FLOW_NOTE);
  if (!fact) return { rules: DEFAULTS, by: "" };
  if (!state.members.get(fact.by)?.owner) return { error: `the flow note was set by ${fact.by}, not the owner, so it's ignored` };
  const rules = parseRules(fact.value);
  return typeof rules === "string" ? { error: rules } : { rules, by: fact.by };
}

const GATE_NOTE = /^gate (\S+) (passed|failed)(?: at ([0-9a-f]{40}))?(?=\s|$)/;

export const gateNote = (name: string, ok: boolean, head: string | undefined, rest: string): string => `gate ${name} ${ok ? "passed" : "failed"}${head ? ` at ${head}` : ""}${rest}`;

export function gateHead(state: ChannelState, t: Frozen<Task>): string | undefined {
  const pr = linkedPr(state, t);
  return pr?.state === "open" ? pr.sha : undefined;
}

function builders(t: Frozen<Task>, pr: Frozen<GithubPr>): (name: string) => boolean {
  const opened = t.rounds.filter((r) => !(r.result.kind === "approved" && r.result.seq === r.seq)).map((r) => r.by);
  const names = new Set([t.owner, ...opened].filter((n) => n !== undefined));
  const author = pr.by?.toLowerCase();
  return (name) => names.has(name) || name.toLowerCase() === author;
}

const gateSaid = (state: ChannelState, t: Frozen<Task>, pr: Frozen<GithubPr> & { sha: string }, name: string): "passed" | "failed" | undefined => {
  const built = builders(t, pr);
  for (const n of [...t.notes].reverse()) {
    const m = GATE_NOTE.exec(n.text);
    if (m?.[1] !== name || m[3] !== pr.sha) continue;
    if (built(n.by) && !state.members.get(n.by)?.owner) continue;
    return m[2] === "passed" ? "passed" : "failed";
  }
  return undefined;
};

export function mergeMethod(allowed: readonly MergeMethod[]): MergeMethod | undefined {
  return allowed.includes("squash") ? "squash" : allowed[0];
}

type Landing = Extract<FlowAction, { kind: "land" | "held" }>;

function landing(state: ChannelState, t: Frozen<Task>, rules: FlowRules, now: number): Landing | undefined {
  if (t.state !== "landing" || t.archived) return undefined;
  const step = currentStep(t);
  if (step?.detector?.kind !== "pr-merged") return undefined;
  const mover = moverOf(state, t, now);
  if (mover?.kind !== "member" || mover.move !== "land") return undefined;
  const pr = linkedPr(state, t);
  if (!pr || pr.state !== "open" || !pr.sha) return undefined;
  const head = { ...pr, sha: pr.sha };
  const held = (why: string): Landing => ({ kind: "held", task: t.id, repo: pr.repo, number: pr.number, why });
  const repo = repoRules(state.github, pr.repo);
  if (!repo) return held(`${pr.repo}'s merge rules aren't read yet, so the checks that must pass are unknown`);
  if (!repo.required.length) return held(`${pr.repo}'s rules require no checks, so green can't mean every check ran`);
  const method = mergeMethod(repo.merge);
  if (!method) return held(`${pr.repo}'s rules allow no merge method`);
  const checks = checksOf(state, pr);
  if (!checks || checks.failed.length || checks.running) return undefined;
  if (!rules.gates.every((g) => gateSaid(state, t, head, g) === "passed")) return undefined;
  const gates = rules.gates.length ? ` and gates ${rules.gates.join(", ")} passed at ${pr.sha.slice(0, 7)}` : "";
  return { kind: "land", task: t.id, repo: pr.repo, number: pr.number, head: pr.sha, method, why: `${checks.passed} checks green at ${pr.sha.slice(0, 7)}${gates}` };
}

function stalled(state: ChannelState, t: Frozen<Task>, rules: FlowRules, now: number): Extract<FlowAction, { kind: "escalate" }> | undefined {
  if (t.state === "done" || t.archived) return undefined;
  const ask = state.openAsks.filter((a) => a.holds?.includes(t.id)).sort((a, b) => a.seq - b.seq)[0];
  if (ask) {
    const since = ask.rts ?? ask.ts;
    if (now - since >= rules.escalateMs) return { kind: "escalate", task: t.id, key: `ask:${ask.seq}`, why: `${taskId(t.id)} has waited ${Math.round((now - since) / MINUTE)}m on #${ask.seq}` };
    return undefined;
  }
  if (t.wait && now - t.wait.at >= rules.escalateMs && (t.wait.until === undefined || t.wait.until > now))
    return { kind: "escalate", task: t.id, key: `wait:${t.wait.seq}`, why: `${taskId(t.id)} has waited ${Math.round((now - t.wait.at) / MINUTE)}m on: ${t.wait.reason}` };
  return undefined;
}

export function planFlow(state: ChannelState, rules: FlowRules, online: (name: string) => boolean, now: number = Date.now()): FlowAction[] {
  if (rules.mode === "off") return [];
  const out: FlowAction[] = [];
  if (rules.place) {
    const idle = new Set(
      agentStates(state, online, now)
        .filter((a) => a.state === "idle" && a.name !== state.lead)
        .map((a) => a.name),
    );
    for (const id of unplacedTasks(state, now)) {
      if (!idle.size) break;
      const ranked = taskCandidates(state, id).filter((c) => idle.has(c.name) && c.queue < rules.limit);
      const pick = ranked.find((c) => c.score > 0) ?? ranked[0];
      if (!pick) continue;
      idle.delete(pick.name);
      out.push({ kind: "place", task: id, to: pick.name, why: pick.score > 0 ? `idle, and has the most context on it (score ${pick.score})` : "idle, and nobody has context on it" });
    }
  }
  for (const t of state.tasks.values()) {
    const land = rules.land ? landing(state, t, rules, now) : undefined;
    if (land) out.push(land);
    const esc = stalled(state, t, rules, now);
    if (esc) out.push(esc);
  }
  return out;
}

export function actionText(a: FlowAction): string {
  if (a.kind === "place") return `place ${taskId(a.task)} on ${a.to}: ${a.why}`;
  if (a.kind === "land") return `merge ${a.repo}#${a.number} for ${taskId(a.task)}: ${a.why}`;
  if (a.kind === "held") return `not merging ${a.repo}#${a.number} for ${taskId(a.task)}: ${a.why}`;
  return `escalate ${taskId(a.task)}: ${a.why}`;
}
