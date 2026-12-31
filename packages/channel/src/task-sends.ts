import { taskId, type Frozen, type Task } from "@kiwi/core/state.ts";
import { ANYONE, roundOf, toOwner, type OnScreen, type TaskSend } from "./task-actions.ts";

export function approveTask(t: Frozen<Task>, on: OnScreen | undefined): TaskSend {
  return {
    body: `${taskId(t.id)} approved`,
    opts: { kind: "event", ev: { op: "task.update", task: t.id, state: "done", verdict: "approved", note: "approved", ...(on ?? roundOf(t)) }, ...toOwner(t) },
  };
}

export function sendBackTask(t: Frozen<Task>, why: string, on: OnScreen | undefined): TaskSend {
  return {
    body: `${taskId(t.id)} rejected`,
    opts: { kind: "event", ev: { op: "task.update", task: t.id, state: "doing", verdict: "rejected", note: why, ...(on ?? roundOf(t)) }, ...toOwner(t) },
  };
}

export function cancelTask(t: Frozen<Task>, note: string, me: string, on: OnScreen | undefined): TaskSend {
  const waiting = t.state === "review" && t.review && t.review !== ANYONE ? [t.review] : [];
  const to = [...new Set([...(t.owner ? [t.owner] : []), ...waiting])].filter((n) => n !== me);
  return {
    body: `${taskId(t.id)} cancelled: ${note}`,
    opts: { kind: "event", ev: { op: "task.update", task: t.id, state: "cancelled", note, ...on }, ...(to.length ? { to } : {}) },
  };
}

export function closeLanding(t: Frozen<Task>, why: string, on: OnScreen | undefined): TaskSend {
  return {
    body: `${taskId(t.id)} closed without landing: ${why}`,
    opts: { kind: "event", ev: { op: "task.update", task: t.id, state: "done", close: why, ...on }, ...toOwner(t) },
  };
}

const others = (names: (string | undefined)[], me: string): { to: string[] } | Record<string, never> => {
  const to = [...new Set(names.filter((n): n is string => !!n && n !== me))];
  return to.length ? { to } : {};
};

export function finishTask(t: Frozen<Task>, me: string, on: OnScreen | undefined): TaskSend {
  return { body: `${taskId(t.id)} done`, opts: { kind: "event", ev: { op: "task.update", task: t.id, state: "done", ...on }, ...others([t.owner], me) } };
}

export function endStep(t: Frozen<Task>, step: string, me: string, on: OnScreen | undefined): TaskSend {
  const to = others([t.owner, t.lander, ...(t.steps ?? []).map((x) => x.by)], me);
  return { body: `${taskId(t.id)} step ${step} done`, opts: { kind: "event", ev: { op: "task.landed", task: t.id, step, ...(on ? { seen: on.seen } : {}) }, ...to } };
}

export function deleteTask(t: Frozen<Task>, me: string, on: OnScreen | undefined): TaskSend {
  return { body: `deleted ${taskId(t.id)}`, opts: { kind: "event", ev: { op: "task.delete", task: t.id, ...on }, ...others([t.owner, t.createdBy], me) } };
}

export function changeReviewer(t: Frozen<Task>, review: string, me: string): TaskSend {
  const to = [...new Set([...(t.owner ? [t.owner] : []), ...(review === ANYONE ? [] : [review])])].filter((n) => n !== me);
  return {
    body: `${taskId(t.id)} review: ${review === ANYONE ? "anyone who hasn't worked on it" : review}`,
    opts: { kind: "event", ev: { op: "task.update", task: t.id, review }, ...(to.length ? { to } : {}) },
  };
}
