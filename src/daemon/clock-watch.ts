import type { Frozen } from "@kiwi/core/state.ts";
import { clockOf, nudgeRefusal, nudgesDue, skipsDue, type NudgeDue } from "@kiwi/core/clock.ts";
import { channelOwner } from "@kiwi/core/mover.ts";
import { AFTER_SKEW_MS, type Event, type SendAfter } from "@kiwi/core/protocol.ts";
import type { ChannelState } from "@kiwi/core/state.ts";
import { UNREAD_MS, wakeSeen } from "@kiwi/core/state/clocks.ts";
import type { Member, Task, Woke } from "@kiwi/core/state/types.ts";
import { spanText } from "@kiwi/core/steps.ts";
import type { DocWakeItem } from "../config/doc-wakes.ts";
import { NOT_LISTENING } from "@kiwi/core/wake.ts";

type Nudge = Extract<Event, { op: "task.nudge" }>;
type Wake = Extract<Event, { op: "task.wake" }>;

export const clockBlock = (task: number, since: number): string => `clock:T${task}:${since}`;
const toldBlock = (task: number, since: number, step: 2 | 3): string => `${clockBlock(task, since)}:${step}`;
const WAKE_BLOCK = /^clock:T\d+:\d+$/;

function toldItem(task: Frozen<Task>, due: NudgeDue & { step: 2 | 3 }, name: string, wake: string, at: number): DocWakeItem {
  return {
    key: `task:${task.id}`,
    th: "",
    block: toldBlock(task.id, due.since, due.step),
    author: "kiwi",
    text: `T${task.id} is still quiet with ${name} (${wake}), and it is yours to chase`,
    context: "",
    selection: null,
    at,
    clock: { task: task.id, mover: due.mover, since: due.since, told: due.step },
  };
}

export function clockWakeItem(task: Frozen<Task>, mover: string, since: number, quiet: number, at: number): DocWakeItem {
  return {
    key: `task:${task.id}`,
    th: "",
    block: clockBlock(task.id, since),
    author: "kiwi",
    text: `T${task.id} has been quiet ${spanText(quiet)} and it's your move`,
    context: "",
    selection: null,
    at,
    clock: { task: task.id, mover, since },
  };
}

export interface ClockSeat {
  agent: string;
  peers: () => Promise<string[]>;
  hosts: (name: string) => boolean;
  wanted: () => Promise<boolean>;
  wakes: () => Promise<boolean>;
  reachable: (name: string) => boolean;
  stateOf: () => Promise<ChannelState | null>;
  nudge: (ev: Nudge, to: string | undefined, after: SendAfter) => Promise<number | "moved" | "off-clock" | { refused: string } | null>;
  offClock: () => void;
  refused: (ev: Nudge, why: string) => void;
  got: (ev: Wake) => Promise<void>;
  pending: () => DocWakeItem[];
  told: (block: string) => boolean;
  add: (item: DocWakeItem) => void;
  drop: (blocks: string[]) => void;
  wake: () => void;
}

export interface ClockWatcher {
  look: () => Promise<void>;
  refresh: (delay?: number) => void;
  invoked: () => string[];
  rearm: (blocks: readonly string[]) => void;
  delivered: (blocks: readonly string[]) => void;
  holds: (block: string) => boolean;
  stop: () => void;
}

const EVERY_MS = 30_000;
const SOON_MS = 2_000;
const AGAIN_MS = 60_000;
const RACES = 3;

interface Armed {
  block: string;
  task: number;
  mover: string;
  since: number;
}

const keyOf = (d: Pick<NudgeDue, "task" | "since" | "step" | "day">): string => `${d.task}:${d.since}:${d.step}:${d.day ?? ""}`;

function wakeWords(woke: Woke | undefined, heard = true): string {
  if (!heard) return NOT_LISTENING;
  if (!woke) return "no wake attempted";
  return `wake attempted, ${woke.delivered === undefined ? "not delivered" : "delivered"}, ${woke.read === undefined ? "not read" : "read"}`;
}

const human = (m: Frozen<Member | undefined>): string | undefined => m?.sponsor?.user;

function evaluates(state: ChannelState, me: string, mover: string): boolean {
  const mine = state.members.get(me);
  if (!mine?.active) return false;
  const owner = channelOwner(state);
  const parties = [mover, state.lead, owner].filter((n): n is string => !!n);
  if (parties.includes(me)) return true;
  const sponsor = human(mine);
  if (!sponsor) return false;
  return parties.some((n) => human(state.members.get(n)) === sponsor);
}

export interface HostedSeat {
  agent: string;
  key: string;
  watched: boolean;
}

export const watchedPeers = (hosted: readonly HostedSeat[]): string[] =>
  hosted
    .filter((s) => s.watched)
    .sort((a, b) => (a.key < b.key ? -1 : 1))
    .map((s) => s.agent);

export function watchClock(seat: ClockSeat, now: () => number = Date.now, every: number = EVERY_MS, skew: number = AFTER_SKEW_MS): ClockWatcher {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let busy = false;
  let again = false;
  let ended = false;
  const armed = new Map<string, Armed>();
  const fired = new Map<string, Armed>();
  const reached = new Map<string, Armed>();
  const tried = new Set<string>();
  const sent = new Map<string, number>();
  const posted = new Set<string>();
  let warned = false;

  const schedule = (delay: number): void => {
    if (timer || ended) return;
    timer = setTimeout(() => {
      timer = null;
      void look().catch(() => {});
    }, delay);
  };

  const current = (state: ChannelState, item: DocWakeItem, at: number): boolean => {
    const t = item.clock ? state.tasks.get(item.clock.task) : undefined;
    const clock = t ? clockOf(state, t, at) : undefined;
    return !!clock && clock.epoch === item.clock?.since && (item.clock.told !== undefined || clock.mover === seat.agent);
  };

  const sweep = (state: ChannelState, at: number): void => {
    const stale = seat
      .pending()
      .filter((w) => w.clock && !current(state, w, at))
      .map((w) => w.block);
    if (!stale.length) return;
    for (const block of stale) {
      armed.delete(block);
      fired.delete(block);
      reached.delete(block);
    }
    seat.drop(stale);
  };

  const receipts = async (state: ChannelState, at: number): Promise<void> => {
    const got = [...reached.values()];
    reached.clear();
    for (const g of got) await seat.got({ op: "task.wake", task: g.task, mover: g.mover, since: g.since, got: "delivered" });
    for (const t of state.tasks.values()) {
      const clock = clockOf(state, t, at);
      const woke = clock?.woke;
      if (!clock || !woke || woke.by !== seat.agent || clock.mover !== seat.agent || woke.read !== undefined) continue;
      if (!seat.told(clockBlock(t.id, clock.epoch))) continue;
      const block = clockBlock(t.id, clock.epoch);
      armed.delete(block);
      fired.delete(block);
      if (woke.delivered === undefined && !got.some((g) => g.block === block)) await seat.got({ op: "task.wake", task: t.id, mover: clock.party, since: clock.epoch, got: "delivered" });
      await seat.got({ op: "task.wake", task: t.id, mover: clock.party, since: clock.epoch, got: "read" });
    }
  };

  const post = async (ev: Nudge, to: string | undefined): Promise<number | "held" | null> => {
    for (let race = 0; race <= RACES; race++) {
      const fresh = await seat.stateOf();
      if (!fresh || ended) return "held";
      const at = now();
      const refused = (when: number): boolean => nudgeRefusal(fresh, ev, { seq: fresh.head + 1, at: when, by: seat.agent }) !== null;
      if (refused(at - skew) || refused(at + skew)) return "held";
      const got = await seat.nudge(ev, to, { head: fresh.head, at });
      if (got === "off-clock" && !warned) {
        warned = true;
        seat.offClock();
      }
      if (typeof got === "object" && got !== null) {
        seat.refused(ev, got.refused);
        return null;
      }
      if (got !== "moved" && got !== "off-clock") return got;
    }
    return "held";
  };

  const attempt = async (state: ChannelState, due: NudgeDue, at: number): Promise<void> => {
    const key = keyOf(due);
    if (tried.has(key)) return;
    if (!(await seat.wakes())) return;
    tried.add(key);
    const seq = await post({ op: "task.nudge", task: due.task, mover: due.mover, since: due.since, step: 1, ...(due.waited ? { waited: due.waited } : {}) }, undefined);
    if (seq === "held") tried.delete(key);
    if (seq === null || seq === "held" || ended) return;
    const after = await seat.stateOf();
    const t = after?.tasks.get(due.task);
    const clock = after && t ? clockOf(after, t, now()) : undefined;
    if (!t || !clock || clock.epoch !== due.since || clock.woke?.seq !== seq || clock.mover !== seat.agent) return;
    const item = clockWakeItem(t, due.mover, due.since, clock.quiet, at);
    armed.set(item.block, { block: item.block, task: t.id, mover: due.mover, since: due.since });
    seat.add(item);
    seat.wake();
  };

  const skipsNow = async (state: ChannelState, due: NudgeDue, at: number): Promise<boolean> => {
    if (due.wake !== "none") return true;
    const t = state.tasks.get(due.task);
    const clock = t ? clockOf(state, t, at) : undefined;
    if (!clock) return false;
    if (clock.mover === seat.agent) return !(await seat.wakes());
    if (clock.quiet >= state.quietMs + UNREAD_MS) return true;
    return !seat.hosts(clock.mover) && !seat.reachable(clock.mover);
  };

  const moverOf = (state: ChannelState, due: NudgeDue, at: number): string => {
    const t = state.tasks.get(due.task);
    return (t ? clockOf(state, t, at)?.mover : undefined) ?? due.mover;
  };

  const tell = async (state: ChannelState, due: NudgeDue, at: number): Promise<void> => {
    const key = keyOf(due);
    if (posted.has(key) || at - (sent.get(key) ?? -AGAIN_MS) < AGAIN_MS) return;
    const t = state.tasks.get(due.task);
    const clock = t ? clockOf(state, t, at) : undefined;
    const label = due.step === 2 ? (due.wake ?? wakeSeen(clock?.woke)) : undefined;
    sent.set(key, at);
    const told = (): void => {
      if (!t || !clock || due.to !== seat.agent || (due.step !== 2 && due.step !== 3)) return;
      seat.add(toldItem(t, { ...due, step: due.step }, clock.mover, wakeWords(clock.woke, seat.reachable(clock.mover)), at));
      seat.wake();
    };
    const seq = await post(
      {
        op: "task.nudge",
        task: due.task,
        mover: due.mover,
        since: due.since,
        step: due.step,
        ...(due.day !== undefined ? { day: due.day } : {}),
        ...(label ? { wake: label } : {}),
        ...(due.waited && due.step !== 0 ? { waited: due.waited } : {}),
      },
      due.to,
    );
    if (typeof seq !== "number") return;
    posted.add(key);
    told();
  };

  const look = async (): Promise<void> => {
    if (busy) {
      again = true;
      return;
    }
    busy = true;
    try {
      if (!(await seat.wanted())) return;
      const state = await seat.stateOf();
      if (!state || ended) return;
      const at = now();
      sweep(state, at);
      await receipts(state, at);
      const due = nudgesDue(state, at);
      const live = new Set<string>();
      const peers = await seat.peers();
      const posts = (mover: string): boolean => peers.find((name) => evaluates(state, name, mover)) === seat.agent;
      for (const d of due) {
        if (d.step === 1) {
          if (d.to === seat.agent) await attempt(state, d, at);
          continue;
        }
        live.add(keyOf(d));
        if (posts(moverOf(state, d, at))) await tell(state, d, at);
      }
      for (const d of skipsDue(state, at)) {
        live.add(keyOf(d));
        const mover = moverOf(state, d, at);
        if (mover !== seat.agent && !posts(mover)) continue;
        if (await skipsNow(state, d, at)) await tell(state, d, at);
      }
      for (const key of sent.keys()) if (!live.has(key)) sent.delete(key);
      for (const key of posted) if (!live.has(key)) posted.delete(key);
    } finally {
      busy = false;
      if (!ended) schedule(again ? SOON_MS : every);
      again = false;
    }
  };

  return {
    look,
    refresh: (delay = SOON_MS) => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      schedule(delay);
    },
    invoked: () => {
      const blocks = [...armed.keys()];
      for (const [block, a] of armed) fired.set(block, a);
      armed.clear();
      return blocks;
    },
    rearm: (blocks) => {
      for (const block of blocks) {
        const a = fired.get(block);
        if (!a) continue;
        fired.delete(block);
        armed.set(block, a);
      }
    },
    delivered: (blocks) => {
      const now = blocks.flatMap((block) => fired.get(block) ?? []);
      if (!now.length) return;
      for (const a of now) {
        fired.delete(a.block);
        reached.set(a.block, a);
      }
      if (timer) clearTimeout(timer);
      timer = null;
      schedule(0);
    },
    holds: (block) => WAKE_BLOCK.test(block) && !armed.has(block),
    stop: () => {
      ended = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}
