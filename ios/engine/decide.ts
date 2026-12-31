import { onScreen, roundOf, type OnScreen } from "@kiwi/channel/task-actions.ts";
import { taskId, type ChannelState, type Frozen, type Task } from "@kiwi/core/state.ts";

import type { CardView, ChangedView, NewsView, PressView, ShownView } from "./wire.ts";

const SETTLE_MS = 1_000;

export function shownOf(state: ChannelState, task: Frozen<Task>): ShownView {
  return onScreen(state.numbered, task) ?? { seen: null, ...roundOf(task) };
}

const covers = (on: ShownView | undefined, now: ShownView): boolean => on !== undefined && (now.seen === null || now.seen === on.seen) && now.round === on.round && now.at === on.at;

function newsOf(state: ChannelState, task: Frozen<Task>, now: ShownView, on: ShownView | undefined): NewsView[] {
  const owner = task.owner ? (state.members.get(task.owner)?.display ?? task.owner) : null;
  const open = task.state === "review" && now.round !== undefined ? { round: now.round, at: now.at ?? null } : null;
  const moved = now.seen !== null && typeof on?.seen === "number" && now.seen !== on.seen;
  const sameRound = on && now.round === on.round && now.at === on.at;
  const news: NewsView[] = [];
  if (moved) news.push({ kind: "owner", name: owner });
  if (!open) news.push({ kind: "noRound" });
  else if (on && !sameRound) news.push({ kind: "round", ...open });
  return news.length ? news : [{ kind: "new", name: owner, ...(open ?? { round: null, at: null }) }];
}

const roundWords = (n: { round: number | null; at: string | null }): string => (n.round === null ? "" : `round ${n.round} at ${n.at ?? "no commit"}`);

const inEnglish = (id: string, news: NewsView): string => {
  switch (news.kind) {
    case "new":
      return `${id} has only just appeared here: ${[news.name ?? "nobody", roundWords(news)].filter(Boolean).join(", ")}.`;
    case "owner":
      return `${id} was reassigned and is now with ${news.name ?? "nobody"}.`;
    case "round":
      return `${id} is now in ${roundWords(news)}.`;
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
  task: number;
  on: ShownView;
  since: number;
}

interface Read {
  on: ShownView;
  from: number;
}

export class Showings {
  private readonly cards = new Map<string, Showing>();
  private readonly read = new Map<number, Read>();

  constructor(private readonly settleMs = SETTLE_MS) {}

  card({ card, task, on, visible, at }: CardView): void {
    const key = `${card}/${task}`;
    const was = this.cards.get(key);
    if (was) this.settle(was, at);
    if (!visible) this.cards.delete(key);
    else if (!was || !covers(was.on, on) || !covers(on, was.on)) this.cards.set(key, { task, on, since: at });
  }

  check(state: ChannelState, task: Frozen<Task>, press: PressView): OnScreen | undefined {
    const now = shownOf(state, task);
    const card = this.cards.get(`${press.card}/${task.id}`);
    if (card) this.settle(card, press.at);
    const pressed = covers(press.on, now);
    const read = this.read.get(task.id);
    const known = read !== undefined && covers(read.on, now) && read.from <= press.at;
    if (task.state === "review" && pressed && (now.seen === null || known)) return onScreen(state.numbered, task);
    throw this.changed(state, task, now, pressed ? read?.on : press.on, false);
  }

  gone(id: number): ChangedError {
    return new ChangedError({ task: id, sent: false, news: [{ kind: "noRound" }], shown: null });
  }

  refusal(state: ChannelState, id: number, on: ShownView): ChangedError | null {
    const task = state.tasks.get(id);
    const now = task && shownOf(state, task);
    return now && !(task.state === "review" && covers(on, now)) ? this.changed(state, task, now, on, true) : null;
  }

  private changed(state: ChannelState, task: Frozen<Task>, now: ShownView, on: ShownView | undefined, sent: boolean): ChangedError {
    return new ChangedError({ task: task.id, sent, news: newsOf(state, task, now, on), shown: task.state === "review" ? now : null });
  }

  private settle({ task, on, since }: Showing, at: number): void {
    const from = since + this.settleMs;
    if (at < from) return;
    const read = this.read.get(task);
    if (!read || !covers(read.on, on) || !covers(on, read.on)) this.read.set(task, { on, from });
    else if (from < read.from) read.from = from;
  }
}
