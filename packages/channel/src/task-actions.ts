import type { Frozen } from "@kiwi/core/state.ts";
import type { SendOptions } from "@kiwi/core/client.ts";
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

function roundOf(t: Frozen<Task>): { round: number; at?: string } | Record<string, never> {
  const open = openRound(t);
  return open ? { round: open.n, ...(open.at ? { at: open.at } : {}) } : {};
}

function toOwner(t: Frozen<Task>): { to: string[] } | Record<string, never> {
  return t.owner ? { to: [t.owner] } : {};
}

export function approveTask(t: Frozen<Task>): TaskSend {
  return {
    body: `${taskId(t.id)} approved`,
    opts: { kind: "event", ev: { op: "task.update", task: t.id, state: "done", verdict: "approved", note: "approved", ...roundOf(t) }, ...toOwner(t) },
  };
}

export function sendBackTask(t: Frozen<Task>, why: string): TaskSend {
  return {
    body: `${taskId(t.id)} rejected`,
    opts: { kind: "event", ev: { op: "task.update", task: t.id, state: "doing", verdict: "rejected", note: why, ...roundOf(t) }, ...toOwner(t) },
  };
}

export function cancelTask(t: Frozen<Task>, note: string, me: string): TaskSend {
  const waiting = t.state === "review" && t.review && t.review !== ANYONE ? [t.review] : [];
  const to = [...new Set([...(t.owner ? [t.owner] : []), ...waiting])].filter((n) => n !== me);
  return {
    body: `${taskId(t.id)} cancelled: ${note}`,
    opts: { kind: "event", ev: { op: "task.update", task: t.id, state: "cancelled", note }, ...(to.length ? { to } : {}) },
  };
}

export function closeLanding(t: Frozen<Task>, why: string): TaskSend {
  return {
    body: `${taskId(t.id)} closed without landing: ${why}`,
    opts: { kind: "event", ev: { op: "task.update", task: t.id, state: "done", close: why }, ...toOwner(t) },
  };
}

export function closeFromGithub(t: Frozen<Task>, c: { cancelled: boolean; note: string }): TaskSend {
  const state = c.cancelled ? "cancelled" : currentStep(t) ? "landing" : "done";
  return {
    body: `${taskId(t.id)} ${state === "landing" ? "landing" : c.cancelled ? "cancelled" : "done"}: ${c.note}`,
    opts: { kind: "event", ev: { op: "task.update", task: t.id, state, note: c.note }, ...toOwner(t) },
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
