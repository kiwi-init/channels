import type { ChannelState, Frozen, Task } from "./state/types.ts";
import { inlineText } from "./membership.ts";
import { moverOf, type Mover } from "./mover.ts";
import { isPerson } from "./state/people.ts";
import { taskId } from "./state/tasks.ts";
import { spanText } from "./steps.ts";

type Board = Pick<ChannelState, "tasks" | "members" | "lead" | "openAsks" | "github" | "leases">;

type Gate =
  | { kind: "decision"; ask: number; by: string }
  | { kind: "check"; step: string; left: number }
  | { kind: "time"; step: string; reason: string; left: number }
  | { kind: "wait"; reason: string; left?: number }
  | { kind: "lease"; name: string; holder?: string }
  | { kind: "member"; name: string; move: string }
  | { kind: "queue"; ahead: number }
  | { kind: "nobody" };

export type AgentState = { name: string } & ({ state: "working"; task: number } | { state: "waiting"; task: number; gate: Gate } | { state: "idle" } | { state: "away" });

const ORDER: readonly string[] = ["doing", "landing", "review", "todo"];

const open = (t: Frozen<Task>): boolean => t.state !== "done" && !t.archived;

function gateOf(m: Mover): Gate {
  if (m.kind === "run") return { kind: "check", step: m.step, left: m.left };
  if (m.kind === "hold") return { kind: "time", step: m.step, reason: m.reason, left: m.left };
  if (m.kind === "wait") return { kind: "wait", reason: m.reason, ...(m.left !== undefined ? { left: m.left } : {}) };
  if (m.kind === "waiting") return { kind: "queue", ahead: m.ahead };
  if (m.kind === "nobody") return { kind: "nobody" };
  if (m.move === "answer" && m.question !== undefined) return { kind: "decision", ask: m.question, by: m.name };
  return { kind: "member", name: m.name, move: m.move };
}

function agentNames(state: Pick<ChannelState, "members">): string[] {
  return [...state.members.values()]
    .filter((m) => m.active && !isPerson(m) && m.kind !== "computer")
    .map((m) => m.name)
    .sort();
}

export function agentStates(state: Board, online: (name: string) => boolean, now: number = Date.now()): AgentState[] {
  const movers = new Map<number, Mover>();
  const owned = new Map<string, Frozen<Task>[]>();
  for (const t of state.tasks.values()) {
    if (!open(t)) continue;
    const m = moverOf(state, t, now);
    if (m) movers.set(t.id, m);
    if (t.owner) owned.set(t.owner, [...(owned.get(t.owner) ?? []), t]);
  }
  return agentNames(state).map((name): AgentState => {
    if (!online(name)) return { name, state: "away" };
    const mine = (owned.get(name) ?? []).toSorted((a, b) => ORDER.indexOf(a.state) - ORDER.indexOf(b.state) || a.id - b.id);
    for (const lease of state.leases.values()) {
      const q = lease.queue.find((x) => x.name === name);
      if (q) return { name, state: "waiting", task: q.task ?? mine[0]?.id ?? 0, gate: { kind: "lease", name: lease.name, ...(lease.holder ? { holder: lease.holder } : {}) } };
    }
    for (const t of mine) {
      const m = movers.get(t.id);
      if (m?.kind === "member" && m.name === name) return { name, state: "working", task: t.id };
    }
    for (const [id, m] of movers) if (m.kind === "member" && m.name === name && m.move !== "assign") return { name, state: "working", task: id };
    const first = mine[0];
    const m = first ? movers.get(first.id) : undefined;
    if (first && m) return { name, state: "waiting", task: first.id, gate: gateOf(m) };
    return { name, state: "idle" };
  });
}

export function unplacedTasks(state: Board, now: number = Date.now()): number[] {
  const out: number[] = [];
  for (const t of state.tasks.values()) {
    if (!open(t)) continue;
    const m = moverOf(state, t, now);
    if (m && (m.kind === "member" || m.kind === "nobody") && m.move === "assign") out.push(t.id);
  }
  return out.sort((a, b) => a - b);
}

function gateText(g: Gate): string {
  if (g.kind === "decision") return `a decision from ${inlineText(g.by, 40)} (#${g.ask})`;
  if (g.kind === "check") return `a run, step ${inlineText(g.step, 80)} (${spanText(g.left)} left)`;
  if (g.kind === "time") return `time, step ${inlineText(g.step, 80)}: ${inlineText(g.reason, 80)} (${spanText(g.left)} left)`;
  if (g.kind === "wait") return `${inlineText(g.reason, 120)}${g.left !== undefined ? ` (at most ${spanText(g.left)})` : ""}`;
  if (g.kind === "lease") return `the lease ${inlineText(g.name, 60)}${g.holder ? `, held by ${inlineText(g.holder, 40)}` : ""}`;
  if (g.kind === "member") return `${inlineText(g.name, 40)} (${g.move})`;
  if (g.kind === "queue") return `its own work, ${g.ahead} ahead`;
  return "nobody: no owner here";
}

function agentLine(a: AgentState): string {
  if (a.state === "working") return `${a.name} · working on ${taskId(a.task)}`;
  if (a.state === "waiting") return `${a.name} · waiting${a.task ? ` on ${taskId(a.task)}` : ""} for ${gateText(a.gate)}`;
  return `${a.name} · ${a.state}`;
}

export function agentLines(agents: readonly AgentState[], unplaced: readonly number[]): string[] {
  if (!agents.length) return [];
  const count = (s: AgentState["state"]) => agents.filter((a) => a.state === s).length;
  const tally = (["working", "waiting", "idle", "away"] as const)
    .map((s) => [s, count(s)] as const)
    .filter(([, n]) => n)
    .map(([s, n]) => `${n} ${s}`)
    .join(" · ");
  const idle = agents.filter((a) => a.state === "idle").map((a) => a.name);
  const lines = [`agents now (${tally}):`, ...agents.map((a) => `  ${agentLine(a)}`)];
  if (idle.length && unplaced.length) lines.push(`  unplaced work: ${unplaced.map(taskId).join(", ")} has no owner while ${idle.join(", ")} ${idle.length === 1 ? "is" : "are"} idle`);
  return lines;
}

export function agentJson(a: AgentState) {
  return {
    name: a.name,
    state: a.state,
    task: a.state === "working" || a.state === "waiting" ? (a.task ? taskId(a.task) : null) : null,
    gate: a.state === "waiting" ? { ...a.gate, text: gateText(a.gate) } : null,
  };
}
