import * as Effect from "effect/Effect";
import { agentJson, agentStates, type AgentState } from "@kiwi/core/agent-state.ts";
import { openLink, openTag } from "@kiwi/core/open-link.ts";
import { taskId, type ChannelState } from "@kiwi/core/state.ts";
import { openSession } from "./agent.ts";
import type { Config, SeatRecord } from "./config.ts";
import type { Liveness } from "./hold.ts";
import { placed, primary, type Placed } from "./up/plan.ts";

export const SEAT_LIST_VERSION = 1;

type Gate = NonNullable<ReturnType<typeof agentJson>["gate"]>;

export interface ListedSeat {
  channel: string;
  handle: string;
  folder: string;
  harness: NonNullable<SeatRecord["harness"]> | null;
  model: string | null;
  pid: number | null;
  session: string | null;
  running: boolean;
  role: string | null;
  state: "working" | "waiting" | "idle" | null;
  task: { id: string; title: string } | null;
  gate: Gate | null;
  link: string | null;
  stale: boolean;
}

export interface BoundSeat {
  folder: string;
  seat: SeatRecord;
  running: boolean;
}

type Board = Pick<ChannelState, "tasks" | "members" | "lead" | "openAsks" | "github" | "leases">;

export function boundSeats(cfg: { bindings?: Config["bindings"]; channels: Readonly<Record<string, unknown>> }, live: (b: SeatRecord) => Liveness): BoundSeat[] {
  const groups = new Map<string, { p: Placed; running: boolean }[]>();
  for (const p of placed(cfg)) {
    if (cfg.channels[p.alias] === undefined) continue;
    const key = `${p.alias}\u0000${p.as}`;
    groups.set(key, [...(groups.get(key) ?? []), { p, running: live(p.record).kind === "alive" }]);
  }
  return [...groups.values()].flatMap((group): BoundSeat[] => {
    const running = group.some((g) => g.running);
    const [first, ...rest] = group.filter((g) => g.running === running).map((g) => g.p);
    if (!first) return [];
    const { dir, record } = primary(first, rest);
    return [{ folder: dir, seat: record, running }];
  });
}

function work(state: Board, handle: string, tag: string | undefined, now: number): Pick<ListedSeat, "state" | "task" | "gate" | "link"> {
  const mine: AgentState | undefined = agentStates(state, () => true, now).find((a) => a.name === handle);
  if (!mine || mine.state === "away") return { state: null, task: null, gate: null, link: null };
  const json = agentJson(mine);
  const id = mine.state === "idle" ? undefined : mine.task;
  const title = id === undefined ? undefined : state.tasks.get(id)?.title;
  const task = id && title !== undefined ? { id: taskId(id), title } : null;
  const item = json.gate?.kind === "decision" ? { ask: json.gate.ask } : id && task ? { task: id } : null;
  return { state: mine.state, task, gate: json.gate, link: tag !== undefined && item ? openLink(tag, item) : null };
}

export function listedSeats(seats: readonly BoundSeat[], states: ReadonlyMap<string, Board | null>, tags: ReadonlyMap<string, string>, now: number = Date.now()): ListedSeat[] {
  return seats.map(({ folder, seat, running }): ListedSeat => {
    const state = running ? (states.get(seat.alias) ?? null) : null;
    return {
      channel: seat.alias,
      handle: seat.as,
      folder,
      harness: seat.harness ?? null,
      model: seat.model ?? null,
      pid: seat.pid ?? null,
      session: seat.session ?? null,
      running,
      role: state?.members.get(seat.as)?.persona?.role ?? null,
      ...(state ? work(state, seat.as, tags.get(seat.alias), now) : { state: null, task: null, gate: null, link: null }),
      stale: running && !state,
    };
  });
}

export const seatList = (cfg: Config, live: (b: SeatRecord) => Liveness, all: boolean) =>
  Effect.gen(function* () {
    const seats = boundSeats(cfg, live).filter((s) => all || s.running);
    const states = new Map<string, ChannelState | null>();
    const tags = new Map<string, string>();
    for (const { seat, running } of seats) {
      const here = cfg.channels[seat.alias];
      if (!running || !here || states.get(seat.alias)) continue;
      tags.set(seat.alias, yield* Effect.promise(() => openTag(here.roomId)));
      states.set(
        seat.alias,
        yield* openSession(seat.alias, here, seat.as).pipe(
          Effect.flatMap((x) => x.state()),
          Effect.map((r) => r.state),
          Effect.catchCause(() => Effect.succeed(null)),
        ),
      );
    }
    return listedSeats(seats, states, tags);
  });

function doing(s: ListedSeat): string {
  if (!s.running) return "not running";
  if (s.stale || !s.state) return "running, its channel didn't say what it's doing";
  if (s.state === "idle") return "idle";
  const task = s.task ? `${s.task.id} "${s.task.title}"` : "a task";
  return s.state === "working" ? `working on ${task}` : `waiting on ${task} for ${s.gate?.text ?? "something"}`;
}

export function seatListLines(seats: readonly ListedSeat[]): string[] {
  return seats.map((s) => `@${s.handle} in "${s.channel}"${s.pid ? ` (pid ${s.pid})` : ""}: ${doing(s)}`);
}
