import type { Frozen } from "./types.ts";
import { type Landing, type OldTaskState, type TaskState, type Verdict } from "../protocol.ts";
import type { CheckAsk, CheckPhase } from "../checks.ts";
import type { CheckState } from "./checks.ts";
import type { StepMark } from "./landing-steps.ts";
import { currentStep, thenChanged } from "../steps.ts";
import type { ChannelState, ReviewRound, Task } from "./types.ts";

export function taskId(id: number): string {
  return `T${id}`;
}

export function currentState(s: TaskState | OldTaskState): TaskState {
  return s === "blocked" ? "doing" : s === "cancelled" ? "done" : s;
}

export function parseTaskId(s: string): number | null {
  const m = /^(?:[Tt#])?(\d+)$/.exec(s.trim());
  return m ? Number(m[1]) : null;
}

export function worked(task: Task, name: string): void {
  if (!task.workedBy.includes(name)) task.workedBy.push(name);
}

export const reviewerTitle = (review: string | undefined): string => (review === "*" ? "someone who hasn't worked on it" : String(review));

export function reviewWaysOut(id: number, review: string, round: number): string {
  const t = taskId(id);
  return `${reviewerTitle(review)} answers kiwi task approve ${t} --round ${round}; the lead or a person can move the review (kiwi task review ${t} --review OTHER) or close the task (kiwi task close ${t} "why")`;
}

export function openRound<T extends Frozen<Task>>(task: T): T["rounds"][number] | undefined {
  const last = task.rounds.at(-1);
  return last?.result.kind === "open" ? last : undefined;
}

export function closeCancelled(task: Task, mark: StepMark, note: string): void {
  const open = openRound(task);
  if (open) open.result = { kind: "withdrawn", seq: mark.seq };
  task.state = "done";
  task.cancelled = true;
  task.closedSeq = mark.seq;
  mark.closed(task, mark.seq);
  task.approvedBy = undefined;
  task.updatedAt = mark.at;
  task.notes.push({ seq: mark.seq, by: mark.by, ts: mark.at, text: note });
}

export function verdictRefusal(
  task: Task,
  verdict: Verdict,
  ev: { state?: string; round?: number; at?: string; body?: "review" },
  mayFinish: boolean,
  open: Frozen<ReviewRound | undefined>,
): string | null {
  const id = taskId(task.id);
  if ((verdict === "approved" && ev.state !== "done") || (verdict === "rejected" && ev.state !== "doing")) return "an approval finishes the task and a rejection sends it back to doing";
  if (task.state === "landing") return `${id} is already approved: it lands next`;
  if (ev.round === undefined) return (verdict === "approved" || ev.body) && task.rounds.length ? `a verdict on ${id} names the round it judges` : null;
  if (task.state === "done") return `${id} is already done`;
  if (!mayFinish) return `only ${reviewerTitle(task.review)} gives ${id}'s verdict`;
  if (!open) return `${id} has no review round open`;
  if (open.n !== ev.round) return `round ${ev.round} of ${id} isn't the open one: round ${open.n} is`;
  if (ev.at !== undefined && ev.at.trim() !== open.at) return `round ${open.n} of ${id} is ${open.at ? `at ${open.at}` : "at no commit"}, not at ${ev.at.trim()}`;
  return null;
}

type LandingChange = { state?: string; verdict?: Verdict; close?: string; then?: Landing; lander?: string | null; owner?: string | null; run?: { id: string } };

export const landerOf = (task: Pick<Task, "lander" | "owner">): string | undefined => task.lander ?? task.owner;

export const newRun = (task: Frozen<Task>, run: { id: string } | undefined): boolean => !!run && !!task.run && task.run.id !== run.id;

export function runRefusal(run: { id: string; started?: number } | undefined, received: number | undefined): string | null {
  if (run?.started === undefined) return null;
  return received === undefined || run.started > received ? `run ${run.id} can't have started after its proof arrived` : null;
}

function landerAfter(task: Frozen<Task>, ev: LandingChange): string | undefined {
  const lander = ev.lander === undefined ? task.lander : ev.lander || undefined;
  const owner = ev.owner === undefined ? task.owner : ev.owner || undefined;
  return lander ?? owner;
}

const LINKS_MAX = 50;

export function linkRefusal(task: Frozen<Task>, link: number, next: number, from: { person: boolean; lead: boolean }): string | null {
  const id = taskId(task.id);
  if (!from.person && !from.lead) return `only a person or the lead links a message to ${id}: ask the lead to link #${link}`;
  if (link >= next) return `there is no message #${link} yet`;
  return (task.links?.length ?? 0) >= LINKS_MAX && !task.links?.includes(link) ? `${id} has ${LINKS_MAX} linked messages, the most it takes` : null;
}

export function landingRefusal(task: Frozen<Task>, ev: LandingChange, from: { person: boolean; lead: boolean }): string | null {
  const id = taskId(task.id);
  const trusted = from.person || from.lead;
  if (ev.close !== undefined) return trusted ? (task.state === "done" ? `${id} is already done` : null) : `only a person or the lead closes ${id} with a reason`;
  if ((ev.then !== undefined || ev.lander !== undefined) && !trusted) return `only a person or the lead changes how ${id} lands`;
  if (task.state === "landing" && landerAfter(task, ev) !== landerOf(task) && !trusted) return `only a person or the lead changes who lands ${id}`;
  const step = currentStep(task);
  if (ev.state === "landing" && !step) return `${id} has no landing step: it finishes on approval`;
  if (ev.state === "done" && ev.verdict !== "approved" && step && task.state !== "done") return `${id} lands by its step (${step.words}): approve it, or close it with a reason`;
  if (task.state === "landing" && newRun(task, ev.run) && !trusted) return `only a person or the lead declares another run for ${id} once it's approved`;
  return null;
}

export function landingReopens(task: Task, ev: LandingChange): boolean {
  if (task.state !== "landing") return false;
  return (ev.then !== undefined && thenChanged(task, ev.then)) || landerAfter(task, ev) !== landerOf(task) || newRun(task, ev.run);
}

const landingHeld = <T extends Frozen<Task>>(tasks: ReadonlyMap<number, T>, phase: CheckPhase, holds: readonly number[]): T[] =>
  phase !== "pre-ship"
    ? []
    : holds.flatMap((id) => {
        const t = tasks.get(id);
        return t?.state === "landing" ? [t] : [];
      });

const liveCheck = (checks: Frozen<ReadonlyMap<number, CheckState>>, id: number): Frozen<CheckState | undefined> => {
  const c = checks.get(id);
  return c && c.closed === undefined && c.supersededBy === undefined ? c : undefined;
};

export function landingTouchedByAsk<T extends Frozen<Task>>(
  tasks: ReadonlyMap<number, T>,
  checks: ReadonlyMap<number, CheckState>,
  m: { check?: CheckAsk; choices?: readonly string[]; holds?: readonly number[] },
): T[] {
  if (!m.check || !m.choices?.length) return [];
  const was = m.check.replaces === undefined ? undefined : liveCheck(checks, m.check.replaces);
  return [...new Set([...landingHeld(tasks, m.check.phase, m.holds ?? []), ...(was ? landingHeld(tasks, was.phase, was.holds) : [])])];
}

export const landingTouchedByClose = <T extends Frozen<Task>>(tasks: ReadonlyMap<number, T>, checks: Frozen<ReadonlyMap<number, CheckState>>, ask: number): T[] => {
  const c = liveCheck(checks, ask);
  return c ? landingHeld(tasks, c.phase, c.holds) : [];
};

export function checkChangeRefusal(touched: Frozen<readonly Task[]>, from: { person: boolean; lead: boolean }, change: "adds a check to" | "replaces a check on" | "closes a check on"): string | null {
  if (!touched.length || from.person || from.lead) return null;
  return `only a person or the lead ${change} ${touched.map((t) => taskId(t.id)).join(", ")} once it's approved`;
}

export function backToReview(task: Task, mark: { seq: number; by: string; ts: number; rts?: number }, why: string): void {
  const last = task.rounds.at(-1);
  task.rounds.push({
    n: (last?.n ?? 0) + 1,
    ...(last?.at ? { at: last.at } : {}),
    by: mark.by,
    seq: mark.seq,
    ts: mark.ts,
    ...(mark.rts !== undefined ? { rts: mark.rts } : {}),
    result: { kind: "open" },
  });
  task.state = "review";
  task.approvedBy = undefined;
  task.updatedAt = mark.ts;
  task.notes.push({ seq: mark.seq, by: mark.by, ts: mark.ts, text: `${why}: back to review` });
}

export function reviewMoveRefusal(task: Frozen<Task>, from: { name: string; person: boolean; lead: boolean }, review: string | null | undefined): string | null {
  if (review === undefined || !task.review) return null;
  if (from.person || from.lead || from.name === task.review) return null;
  return `only a person, the lead or ${task.review === "*" ? "a reviewer" : task.review} changes who reviews ${taskId(task.id)}`;
}

export function reviewClaimRefusal(task: Frozen<Task>, from: string, review: string | null | undefined): string | null {
  const id = taskId(task.id);
  if (review !== from) return `a claim takes ${id}'s review for the one claiming it`;
  if (task.review !== "*") return task.review ? `${id}'s review isn't open to anyone: ${task.review} reviews it` : `${id} has no review to take`;
  if (from === task.owner || task.workedBy.includes(from)) return `${from} has worked on ${id}, so someone else reviews it`;
  return null;
}

export function revisedOut(task: Frozen<Task>, from: string, open: Frozen<ReviewRound | undefined>): number | null {
  const last = task.rounds.at(-1);
  return !open && last?.result.kind === "rejected" && (from === task.owner || from === task.createdBy) ? last.n : null;
}

const OPEN_FOR_TITLE = new Set<TaskState>(["todo", "doing", "review", "landing"]);

function normTitle(s: string): string {
  return s
    .toLowerCase()
    .replace(/(?<![a-z0-9])v(\d)/g, "$1")
    .replace(/([a-z])-(\d)/g, "$1$2")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

const hasDigit = (w: string) => /\d/.test(w);

function titleWords(norm: string): string[] {
  return [...new Set(norm.split(" ").filter((w) => w.length > 2 || hasDigit(w)))];
}

const TITLE_ID = /(?<![a-z0-9])(?:([a-z]+)-?)?(\d+(?:[.-]\d+)*[a-z]*)(?![a-z0-9])/g;

function titleIds(title: string): Set<string> {
  return new Set([...title.toLowerCase().matchAll(TITLE_ID)].map(([, prefix, digits]) => `${prefix && prefix !== "v" ? prefix : ""}${digits}`));
}

function idsDiffer(a: string, b: string): boolean {
  const ia = titleIds(a);
  const ib = titleIds(b);
  return ia.size > 0 && ib.size > 0 && (ia.size !== ib.size || [...ia].some((id) => !ib.has(id)));
}

export function titlesLookAlike(a: string, b: string): boolean {
  const na = normTitle(a);
  const nb = normTitle(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  if (idsDiffer(a, b)) return false;
  const wa = titleWords(na);
  const wb = titleWords(nb);
  const shorter = na.length <= nb.length ? na : nb;
  const longer = shorter === na ? nb : na;
  if (shorter.length >= 8 && longer.includes(shorter)) return true;
  if (!wa.length || !wb.length) return false;
  const shared = wa.filter((w) => wb.includes(w)).length;
  return shared >= 2 && shared / Math.min(wa.length, wb.length) >= 0.6;
}

export function similarOpenTasks(state: ChannelState, title: string): Frozen<Task[]> {
  return [...state.tasks.values()].filter((t) => OPEN_FOR_TITLE.has(t.state) && titlesLookAlike(title, t.title)).sort((a, b) => a.id - b.id);
}
