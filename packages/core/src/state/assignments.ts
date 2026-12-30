import type { Event } from "../protocol.ts";
import { currentStep, stepText, type LandingStep } from "../steps.ts";
import type { TaskPlace } from "../task-place.ts";
import type { TaskSnapshot } from "../task-snapshot.ts";
import { hasOpenSteps } from "./landing-steps.ts";
import { openRound, revisedOut, taskId } from "./tasks.ts";
import type { Frozen, Task } from "./types.ts";

const PAST_ASSIGNMENTS_KEPT = 5;

type NumberedEvent = Extract<Event, { op: "task.update" | "task.landed" | "task.steps" | "task.wait" | "task.wait.end" | "task.first" | "task.delete" }>;

interface Sender {
  name: string;
  person: boolean;
  lead: boolean;
}

const NOTE_FIELDS = new Set(["op", "task", "on", "seen", "note"]);
const VERDICT_FIELDS = new Set([...NOTE_FIELDS, "state", "verdict", "round", "at", "body", "runs"]);
const REVIEW_FIELDS = new Set([...NOTE_FIELDS, "review", "claim"]);
const WAY_OUT_FIELDS = new Set([...NOTE_FIELDS, "state", "round"]);
const JUDGING_STATES = new Set(["review", "landing", "done", "cancelled"]);

const only = (ev: object, fields: ReadonlySet<string>): boolean => Object.entries(ev).every(([key, value]) => value === undefined || fields.has(key));

const assignmentOf = (numbered: number | null, task: Frozen<Task>): number | undefined => (numbered === null || !task.owner ? undefined : (task.assigned?.seq ?? numbered));

export const seenBy = (numbered: number, task: Frozen<Task>): number => task.assigned?.since ?? task.freed ?? Math.max(task.id, numbered);

const movedOn = (numbered: number, task: Frozen<Task>): string => `${withWhom(numbered, task)}: look at it again before you change it`;

function withWhom(numbered: number, task: Frozen<Task>): string {
  return task.owner ? `${taskId(task.id)} is with ${task.owner} since #${task.assigned?.since ?? numbered}` : `${taskId(task.id)} is with nobody now`;
}

function outsiderMay(task: Frozen<Task>, ev: NumberedEvent, from: string): boolean {
  if (ev.op !== "task.update") return true;
  const reviews = task.review === from || (task.review === "*" && !task.workedBy.includes(from));
  if (ev.claim || (ev.review !== undefined && task.review === from)) return only(ev, REVIEW_FIELDS);
  if (reviews && (ev.verdict !== undefined || ev.state === "done")) return only(ev, VERDICT_FIELDS);
  return ev.state === "cancelled" && ev.round !== undefined && revisedOut(task, from, openRound(task)) === ev.round && only(ev, WAY_OUT_FIELDS);
}

const ENDING_STATES = new Set(["landing", "done", "cancelled"]);

function decides(ev: NumberedEvent): boolean {
  if (ev.op === "task.delete") return true;
  if (ev.op === "task.landed") return !("step" in ev && ev.artifact);
  return ev.op === "task.update" && (ev.verdict !== undefined || (ev.state !== undefined && ENDING_STATES.has(ev.state)));
}

function decisionRefusal(numbered: number, task: Frozen<Task>, ev: NumberedEvent): string | null {
  if (!decides(ev)) return null;
  const open = openRound(task);
  const sameRound = (ev.op !== "task.update" && ev.op !== "task.delete") || (open ? ev.round === open.n && (ev.at?.trim() || undefined) === open.at : ev.round === undefined);
  if (ev.seen === seenBy(numbered, task) && sameRound) return null;
  const round = open ? `, with round ${open.n} open ${open.at ? `at ${open.at}` : "at no commit"}` : "";
  return `${withWhom(numbered, task)}${round}: nothing changed, look at it again and decide`;
}

export const landingStep = (task: Frozen<Task>): Frozen<LandingStep> | undefined => (task.state === "landing" ? currentStep(task) : undefined);

function stepRefusal(task: Frozen<Task>, ev: NumberedEvent): string | null {
  if (ev.op !== "task.delete" && !(ev.op === "task.update" && (ev.state === "done" || ev.state === "cancelled"))) return null;
  const open = landingStep(task);
  if (ev.step === open?.id) return null;
  const id = taskId(task.id);
  if (!open) return `${id} was at step ${ev.step} and has no step open now: nothing changed, look at it again and decide`;
  const now = `${id} is at step ${stepText(open)} now`;
  return ev.step === undefined
    ? `${now}, and this command names no step: nothing changed. Look at it again and decide, and update Kiwi there if this comes back`
    : `${now}, not at ${ev.step}: nothing changed, look at it again and decide`;
}

export function firstApprovalRefusal(numbered: number | null, task: Frozen<Task>, ev: Extract<Event, { op: "task.update" }>, person: boolean, openHeads: () => string[]): string | null {
  if (numbered === null || !person || ev.verdict !== "approved" || openRound(task) || !hasOpenSteps(task)) return null;
  const at = ev.at?.trim() || undefined;
  const heads = openHeads();
  if (at !== undefined && (!heads.length || heads.includes(at))) return null;
  if (heads.length > 1) return `${withWhom(numbered, task)}, with open pull requests at ${heads.join(" and ")}: nothing changed, name the commit you approve`;
  if (heads.length) return `${withWhom(numbered, task)}, with its pull request at ${heads[0]}: nothing changed, look at it again and decide`;
  return `${taskId(task.id)} lands in steps and no commit is known for it: nothing changed, open a review round at the commit first`;
}

export const holderRefusal = (numbered: number | null, task: Frozen<Task>, ev: NumberedEvent, from: Sender): string | null =>
  numbered === null ? null : (assignmentRefusal(numbered, task, ev, from) ?? stepRefusal(task, ev));

function assignmentRefusal(numbered: number, task: Frozen<Task>, ev: NumberedEvent, from: Sender): string | null {
  if (from.person) return decisionRefusal(numbered, task, ev);
  if (ev.op === "task.update" && ev.note !== undefined && only(ev, NOTE_FIELDS)) return null;
  const current = assignmentOf(numbered, task);
  if (task.owner === from.name) return ev.on === current ? null : `${withWhom(numbered, task)}, held by another session or none yet`;
  if (ev.on !== undefined) return withWhom(numbered, task);
  if (!from.lead && !outsiderMay(task, ev, from.name)) return task.owner ? withWhom(numbered, task) : `${taskId(task.id)} has no owner: claim it first`;
  return ev.seen === seenBy(numbered, task) ? null : movedOn(numbered, task);
}

export function moveRefusal(numbered: number | null, task: Frozen<Task>, ev: Extract<Event, { op: "task.update" }>, from: Sender): string | null {
  if (numbered === null || !moves(task, ev.owner)) return null;
  const id = taskId(task.id);
  if (ev.owner && !from.person && !from.lead) return ev.owner === from.name ? `${id} is taken with a claim` : `only the lead or a person gives ${id} to ${ev.owner}`;
  if (ev.verdict !== undefined || ev.kept !== undefined || (ev.state !== undefined && JUDGING_STATES.has(ev.state)))
    return `nothing changed: ${id}'s owner and its state or review change in two steps, one after the other`;
  return null;
}

export function judgeRefusal(numbered: number | null, task: Frozen<Task>, ev: Extract<Event, { op: "task.update" }>, from: Sender): string | null {
  if (numbered === null || from.person || task.owner === from.name) return null;
  const open = openRound(task);
  const settles = (ev.state === "done" || ev.state === "landing") && ev.close === undefined && (!!task.review || !!ev.review || !!open);
  if (ev.verdict === undefined && !settles) return null;
  const id = taskId(task.id);
  if (ev.round === undefined) return `a verdict on ${id} names the round it judges`;
  if (!open) return `${id} has no review round open`;
  if (open.n !== ev.round) return `round ${ev.round} of ${id} isn't the open one: round ${open.n} is`;
  return ev.at === undefined || ev.at.trim() === open.at ? null : `round ${open.n} of ${id} is ${open.at ? `at ${open.at}` : "at no commit"}, not at ${ev.at.trim()}`;
}

export function claimRefusal(numbered: number | null, task: Frozen<Task>, ev: { on?: number; seen?: number }, from: Omit<Sender, "lead">): string | null {
  if (numbered === null) return null;
  if (task.owner === from.name) return holdRefusal(numbered, task, ev.on ?? -1, from.name);
  if (ev.on !== undefined) return withWhom(numbered, task);
  return from.person || ev.seen === seenBy(numbered, task) ? null : movedOn(numbered, task);
}

type Speaker = Omit<Sender, "lead">;

export const messageCounts = (numbered: number | null, task: Frozen<Task>, on: number | undefined, from: Speaker): boolean =>
  numbered === null || from.person || task.owner !== from.name || on === assignmentOf(numbered, task);

export function eventCounts(numbered: number | null, task: Frozen<Task>, ev: Event, from: Speaker): boolean {
  if (numbered === null || from.person) return true;
  if (task.owner === from.name) return "on" in ev && ev.on === assignmentOf(numbered, task);
  return "seen" in ev && ev.seen === seenBy(numbered, task);
}

export const moves = (task: Frozen<Task>, owner: string | null | undefined): boolean => owner !== undefined && (owner || undefined) !== task.owner;

export function holdRefusal(numbered: number | null, task: Frozen<Task>, on: number, from: string): string | null {
  if (numbered === null) return "this channel doesn't number its assignments";
  if (task.state === "done") return `${taskId(task.id)} is already done`;
  return task.owner === from && assignmentOf(numbered, task) === on ? null : withWhom(numbered, task);
}

function remember(numbered: number, task: Task): void {
  const seq = assignmentOf(numbered, task);
  if (seq !== undefined && task.owner && (task.assigned?.place || task.snapshot))
    task.past = [...(task.past ?? []), { seq, owner: task.owner, ...(task.assigned?.place ? { place: task.assigned.place } : {}), ...(task.snapshot ? { snapshot: task.snapshot } : {}) }].slice(
      -PAST_ASSIGNMENTS_KEPT,
    );
  delete task.snapshot;
}

export function takeHold(numbered: number, task: Task, seq: number, hold: string, place: TaskPlace | undefined): void {
  const since = task.assigned?.since ?? numbered;
  remember(numbered, task);
  task.assigned = { seq, since, hold, ...(place ? { place } : {}) };
}

export function reassign(numbered: number, task: Task, seq: number, owner: string | undefined, held: { hold?: string; place?: TaskPlace } = {}): void {
  remember(numbered, task);
  delete task.assigned;
  delete task.freed;
  if (!owner) task.freed = seq;
  if (owner) task.assigned = { seq, since: seq, ...(held.hold !== undefined ? { hold: held.hold } : {}), ...(held.place ? { place: held.place } : {}) };
  if (task.state === "done") return;
  const last = task.rounds.at(-1);
  if (last?.result.kind === "open" || last?.result.kind === "approved") last.result = { kind: "withdrawn", seq };
  task.approvedBy = undefined;
  if (task.state === "review" || task.state === "landing") task.state = "todo";
}

export function saveSnapshot(numbered: number, task: Task, on: number | undefined, snapshot: TaskSnapshot): string | null {
  if (task.owner === snapshot.by && assignmentOf(numbered, task) === on) {
    task.snapshot = snapshot;
    return null;
  }
  const past = task.past?.find((p) => p.seq === on && p.owner === snapshot.by);
  if (!past) return withWhom(numbered, task);
  if (past.late) return `the work ${snapshot.by} left on ${taskId(task.id)} was already saved again after it moved on`;
  past.late = snapshot;
  return null;
}
