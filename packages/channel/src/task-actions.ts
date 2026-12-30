import type { Frozen } from "@kiwi/core/state.ts";
import type { SendOptions } from "@kiwi/core/client.ts";
import { omit } from "@kiwi/core/omit.ts";
import { seenBy } from "@kiwi/core/state/assignments.ts";
import { currentStep } from "@kiwi/core/steps.ts";
import { openRound, taskId, type Task } from "@kiwi/core/state.ts";

export const ANYONE = "*";

type ReviewAction = "none" | "send-back" | "verdict";

export type TaskActions = { kind: "hidden" } | { kind: "open"; review: ReviewAction };

export interface TaskSend {
  body: string;
  opts: SendOptions;
}

function reviewsMe(t: Frozen<Task>, me: string): boolean {
  return t.state === "review" && t.review === me;
}

function mayReview(t: Frozen<Task>, me: string): boolean {
  return reviewsMe(t, me) || (t.state === "review" && t.review === ANYONE && t.owner !== me && !t.workedBy.includes(me));
}

const hasVerdictToGive = (t: Frozen<Task>): boolean => !!openRound(t) || t.rounds.length === 0;

export function reviewsFor<T extends Frozen<Task>>(tasks: Iterable<T>, me: string, person: boolean): T[] {
  return person ? [...tasks].filter((t) => reviewsMe(t, me) && hasVerdictToGive(t)) : [];
}

export function taskActions(t: Frozen<Task>, me: string, person: boolean): TaskActions {
  if (!person || t.state === "done") return { kind: "hidden" };
  if (t.state !== "review") return { kind: "open", review: "none" };
  const judges = (!t.review || mayReview(t, me)) && hasVerdictToGive(t);
  return { kind: "open", review: judges ? "verdict" : "send-back" };
}

function roundOf(t: Frozen<Task>): { round?: number; at?: string } {
  const open = openRound(t);
  return open ? { round: open.n, ...(open.at ? { at: open.at } : {}) } : {};
}

type Decided = { seen: number } & ReturnType<typeof roundOf>;

export type OnScreen = Decided & { step?: string };

function stepOf(t: Frozen<Task>): { step?: string } {
  const step = t.state === "landing" ? currentStep(t) : undefined;
  return step ? { step: step.id } : {};
}

function decided(on: OnScreen | undefined): Decided | undefined {
  return on && omit(on, "step");
}

export const onScreen = (numbered: number | null, t: Frozen<Task>): OnScreen | undefined => (numbered === null ? undefined : { seen: seenBy(numbered, t), ...roundOf(t), ...stepOf(t) });

export const sameOnScreen = (a: OnScreen, b: OnScreen | undefined): boolean => a.seen === b?.seen && a.round === b.round && a.at === b.at && a.step === b.step;

function toOwner(t: Frozen<Task>): { to: string[] } | Record<string, never> {
  return t.owner ? { to: [t.owner] } : {};
}

export function approveTask(t: Frozen<Task>, on: OnScreen | undefined): TaskSend {
  return {
    body: `${taskId(t.id)} approved`,
    opts: { kind: "event", ev: { op: "task.update", task: t.id, state: "done", verdict: "approved", note: "approved", ...(decided(on) ?? roundOf(t)) }, ...toOwner(t) },
  };
}

export function sendBackTask(t: Frozen<Task>, why: string, on: OnScreen | undefined): TaskSend {
  return {
    body: `${taskId(t.id)} rejected`,
    opts: { kind: "event", ev: { op: "task.update", task: t.id, state: "doing", verdict: "rejected", note: why, ...(decided(on) ?? roundOf(t)) }, ...toOwner(t) },
  };
}

export function cancelTask(t: Frozen<Task>, note: string, me: string, on: OnScreen | undefined): TaskSend {
  const waiting = t.state === "review" && t.review && t.review !== ANYONE ? [t.review] : [];
  const to = [...new Set([...(t.owner ? [t.owner] : []), ...waiting])].filter((n) => n !== me);
  return {
    body: `${taskId(t.id)} cancelled: ${note}`,
    opts: { kind: "event", ev: { op: "task.update", task: t.id, state: "cancelled", note, ...decided(on) }, ...(to.length ? { to } : {}) },
  };
}

export function closeLanding(t: Frozen<Task>, why: string, on: OnScreen | undefined): TaskSend {
  return {
    body: `${taskId(t.id)} closed without landing: ${why}`,
    opts: { kind: "event", ev: { op: "task.update", task: t.id, state: "done", close: why, ...decided(on) }, ...toOwner(t) },
  };
}

const others = (names: (string | undefined)[], me: string): { to: string[] } | Record<string, never> => {
  const to = [...new Set(names.filter((n): n is string => !!n && n !== me))];
  return to.length ? { to } : {};
};

export function finishTask(t: Frozen<Task>, me: string, on: OnScreen | undefined): TaskSend {
  return { body: `${taskId(t.id)} done`, opts: { kind: "event", ev: { op: "task.update", task: t.id, state: "done", ...decided(on) }, ...others([t.owner], me) } };
}

export function endStep(t: Frozen<Task>, step: string, me: string, on: OnScreen | undefined): TaskSend {
  const to = others([t.owner, t.lander, ...(t.steps ?? []).map((x) => x.by)], me);
  return { body: `${taskId(t.id)} step ${step} done`, opts: { kind: "event", ev: { op: "task.landed", task: t.id, step, ...(on ? { seen: on.seen } : {}) }, ...to } };
}

export function deleteTask(t: Frozen<Task>, me: string, on: OnScreen | undefined): TaskSend {
  return { body: `deleted ${taskId(t.id)}`, opts: { kind: "event", ev: { op: "task.delete", task: t.id, ...decided(on) }, ...others([t.owner, t.createdBy], me) } };
}

export function closeFromGithub(t: Frozen<Task>, c: { cancelled: boolean; note: string }, on: OnScreen | undefined): TaskSend {
  const state = c.cancelled ? "cancelled" : currentStep(t) ? "landing" : "done";
  return {
    body: `${taskId(t.id)} ${state === "landing" ? "landing" : c.cancelled ? "cancelled" : "done"}: ${c.note}`,
    opts: { kind: "event", ev: { op: "task.update", task: t.id, state, note: c.note, ...decided(on) }, ...toOwner(t) },
  };
}

export function changeReviewer(t: Frozen<Task>, review: string, me: string): TaskSend {
  const to = [...new Set([...(t.owner ? [t.owner] : []), ...(review === ANYONE ? [] : [review])])].filter((n) => n !== me);
  return {
    body: `${taskId(t.id)} review: ${review === ANYONE ? "anyone who hasn't worked on it" : review}`,
    opts: { kind: "event", ev: { op: "task.update", task: t.id, review }, ...(to.length ? { to } : {}) },
  };
}

export function assignTask(t: Frozen<Task>, to: string, why: string): TaskSend {
  return {
    body: `${taskId(t.id)} is ${to}'s now: ${why}`,
    opts: { kind: "event", ev: { op: "task.update", task: t.id, owner: to, note: `assigned to ${to}: ${why}` }, to: [to] },
  };
}
