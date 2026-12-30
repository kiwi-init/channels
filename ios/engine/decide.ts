import { onScreen, sameOnScreen, type OnScreen } from "@kiwi/channel/task-actions.ts";
import { taskId, type ChannelState, type Frozen, type Task } from "@kiwi/core/state.ts";

import type { ChangedView, NewsView, ShownView } from "./wire.ts";

const SETTLE_MS = 1_000;

function newsOf(state: ChannelState, task: Frozen<Task>, now: OnScreen, on: OnScreen | null): NewsView[] {
  if (!on) return [{ kind: "new" }];
  const owner = task.owner ? (state.members.get(task.owner)?.display ?? task.owner) : null;
  const sameRound = now.round === on.round && now.at === on.at;
  const reviewing = task.state === "review";
  return [
    ...(now.seen === on.seen ? [] : [{ kind: "owner" as const, name: owner }]),
    ...(reviewing && sameRound ? [] : [reviewing && now.round !== undefined ? { kind: "round" as const, round: now.round, at: now.at ?? null } : { kind: "noRound" as const }]),
  ];
}

const inEnglish = (id: string, news: NewsView): string => {
  switch (news.kind) {
    case "new":
      return `${id} has only just appeared here.`;
    case "owner":
      return `${id} was reassigned and is now with ${news.name ?? "nobody"}.`;
    case "round":
      return `${id} is now in round ${news.round} at ${news.at ?? "no commit"}.`;
    case "noRound":
      return `${id} has no open review now.`;
    default:
      return news satisfies never;
  }
};

export class ChangedError extends Error {
  constructor(readonly changed: ChangedView) {
    const id = taskId(changed.task);
    super([changed.sent ? "It was sent, but the channel refused it." : "Nothing was sent.", ...changed.news.map((n) => inEnglish(id, n)), "Check it and press again."].join(" "));
  }
}

interface Showing {
  now: OnScreen;
  since: number;
  settled: OnScreen | null;
}

export class Showings {
  private readonly tasks = new Map<number, Showing>();
  private inFront = false;

  constructor(private readonly settleMs = SETTLE_MS) {}

  front(on: boolean, at: number): void {
    if (on === this.inFront) return;
    for (const [id, was] of this.tasks) this.tasks.set(id, { now: was.now, since: at, settled: this.settledAt(was, at) });
    this.inFront = on;
  }

  drew(state: ChannelState, tasks: readonly number[], at: number): void {
    for (const id of this.tasks.keys()) if (!tasks.includes(id)) this.tasks.delete(id);
    for (const id of tasks) {
      const task = state.tasks.get(id);
      const now = task && onScreen(state.numbered, task);
      const was = this.tasks.get(id);
      if (!now) this.tasks.delete(id);
      else if (!was) this.tasks.set(id, { now, since: at, settled: null });
      else if (!sameOnScreen(now, was.now)) this.tasks.set(id, { now, since: at, settled: this.settledAt(was, at) });
    }
  }

  check(state: ChannelState, task: Frozen<Task>, on: ShownView | null, at: number): OnScreen | undefined {
    const now = onScreen(state.numbered, task);
    if (!now) return on ?? undefined;
    const showing = this.tasks.get(task.id);
    const settled = showing ? this.settledAt(showing, at) : now;
    const pressed = on && sameOnScreen(now, on) ? settled : on;
    if (task.state === "review" && pressed && sameOnScreen(now, pressed)) return now;
    throw this.changed(state, task, now, pressed, false);
  }

  gone(id: number): ChangedError {
    return new ChangedError({ task: id, sent: false, news: [{ kind: "noRound" }], shown: null });
  }

  refusal(state: ChannelState, id: number, on: OnScreen | undefined): ChangedError | null {
    const task = state.tasks.get(id);
    const now = task && onScreen(state.numbered, task);
    return now && !(on && task.state === "review" && sameOnScreen(now, on)) ? this.changed(state, task, now, on ?? null, true) : null;
  }

  private changed(state: ChannelState, task: Frozen<Task>, now: OnScreen, on: OnScreen | null, sent: boolean): ChangedError {
    if (this.tasks.has(task.id)) this.tasks.set(task.id, { now, since: 0, settled: now });
    return new ChangedError({ task: task.id, sent, news: newsOf(state, task, now, on), shown: task.state === "review" ? now : null });
  }

  private settledAt(showing: Showing, at: number): OnScreen | null {
    return this.inFront && at - showing.since >= this.settleMs ? showing.now : showing.settled;
  }
}
