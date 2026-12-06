import type { ChannelState, Frozen, Task } from "./state/types.ts";
import type { Message } from "./protocol.ts";
import { clockOf } from "./clock.ts";
import { inlineText } from "./membership.ts";
import { moverOf, moverText, type Mover } from "./mover.ts";
import { statusOf, statusWord } from "./status.ts";
import { taskId } from "./state/tasks.ts";
import { spanText } from "./steps.ts";

interface Row {
  task: number;
  title: string;
}

export interface Since {
  from: number;
  landed: (Row & { how: string })[];
  dropped: Row[];
  started: Row[];
  added: Row[];
  stuck: (Row & { mover: string; quiet: number })[];
  bottleneck?: { gate: string; tasks: number[] };
}

const row = (t: Frozen<Task>): Row => ({ task: t.id, title: t.title });

const open = (t: Frozen<Task>): boolean => t.state !== "done" && !t.archived;

export function seqAt(messages: readonly Frozen<Message>[], at: number): number {
  for (const m of messages) if ((m.rts ?? m.ts) >= at) return m.seq - 1;
  return messages.at(-1)?.seq ?? 0;
}

function gateKey(m: Mover): string | undefined {
  if (m.kind === "member") return m.move === "work" || m.move === "start" ? undefined : moverText({ ...m, step: undefined, why: undefined });
  if (m.kind === "waiting") return `${m.owner}'s own queue`;
  if (m.kind === "run") return `a run, step ${m.step}`;
  if (m.kind === "wait") return m.reason;
  if (m.kind === "hold") return `a held step, ${m.step}`;
  return undefined;
}

function bottleneckOf(state: ChannelState, now: number): Since["bottleneck"] {
  const by = new Map<string, number[]>();
  for (const t of state.tasks.values()) {
    if (!open(t)) continue;
    const m = moverOf(state, t, now);
    const key = m && gateKey(m);
    if (key) by.set(key, [...(by.get(key) ?? []), t.id]);
  }
  let best: Since["bottleneck"];
  for (const [gate, tasks] of by) if (tasks.length >= 2 && (!best || tasks.length > best.tasks.length)) best = { gate, tasks: tasks.sort((a, b) => a - b) };
  return best;
}

export function sinceOf(state: ChannelState, messages: readonly Frozen<Message>[], from: number, now: number = Date.now()): Since {
  const started = new Set<number>();
  for (const m of messages) {
    if (m.seq <= from || m.ev?.op !== "task.update" || m.ev.state !== "doing") continue;
    started.add(m.ev.task);
  }
  const landed: Since["landed"] = [];
  const dropped: Row[] = [];
  const added: Row[] = [];
  const stuck: Since["stuck"] = [];
  const startedRows: Row[] = [];
  for (const t of [...state.tasks.values()].sort((a, b) => a.id - b.id)) {
    if (t.state === "done" && (t.closedSeq ?? 0) > from) {
      if (t.cancelled) dropped.push(row(t));
      else landed.push({ ...row(t), how: statusWord(statusOf(state, t)) });
      continue;
    }
    if (!open(t)) continue;
    if (t.id > from) added.push(row(t));
    else if (started.has(t.id)) startedRows.push(row(t));
    const clock = clockOf(state, t, now);
    if (clock && clock.quiet >= state.quietMs) stuck.push({ ...row(t), mover: clock.mover, quiet: clock.quiet });
  }
  const bottleneck = bottleneckOf(state, now);
  return { from, landed, dropped, started: startedRows, added, stuck, ...(bottleneck ? { bottleneck } : {}) };
}

const title = (r: Row): string => `${taskId(r.task)} ${inlineText(r.title, 60)}`;

export function sinceLines(s: Since, label: string): string[] {
  const lines = [`since ${label} (after #${s.from}):`];
  const list = (head: string, rows: string[]) => {
    if (rows.length) lines.push(`  ${head} (${rows.length}):`, ...rows.map((r) => `    ${r}`));
  };
  list(
    "landed",
    s.landed.map((r) => `${title(r)} · ${r.how}`),
  );
  list("started", s.started.map(title));
  list("new", s.added.map(title));
  list(
    "stuck",
    s.stuck.map((r) => `${title(r)} · ${inlineText(r.mover, 40)} quiet ${spanText(r.quiet)}`),
  );
  list("dropped", s.dropped.map(title));
  if (s.bottleneck) lines.push(`  bottleneck: ${inlineText(s.bottleneck.gate, 160)} holds ${s.bottleneck.tasks.map(taskId).join(", ")}`);
  if (lines.length === 1) lines.push("  nothing moved");
  return lines;
}

const OWN_MOVES = new Set(["work", "start"]);

export function waitingOn(state: ChannelState, now: number = Date.now()): { who: string; tasks: number[] } | undefined {
  const by = new Map<string, number[]>();
  for (const t of state.tasks.values()) {
    if (!open(t)) continue;
    const m = moverOf(state, t, now);
    if (m?.kind === "member" && !OWN_MOVES.has(m.move)) by.set(m.name, [...(by.get(m.name) ?? []), t.id]);
  }
  let best: { who: string; tasks: number[] } | undefined;
  for (const [who, tasks] of by) if (tasks.length >= 2 && (!best || tasks.length > best.tasks.length)) best = { who, tasks: tasks.sort((a, b) => a - b) };
  return best;
}
