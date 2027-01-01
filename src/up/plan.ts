import type { Config, SeatRecord } from "../config.ts";
import type { UpOutcome } from "@kiwi/core/up-outcome.ts";
import { holderGone, OLDER_LOOP, type Liveness } from "../hold.ts";
import { printedLine } from "./launch.ts";
import { launchView, type LaunchView } from "./launch-record.ts";
import { isLoopHarness, type LoopHarness } from "../loop/recipes.ts";
import type { StoppedSeat } from "./running.ts";
import { realpathSync } from "node:fs";
import { savedMcodeSession, type McodeSession } from "../mcode.ts";

export interface SeatAt {
  alias: string;
  as: string;
  dir: string;
}

export type SeatPlan =
  | (SeatAt & { kind: "restore"; harness: "claude"; launch: Extract<LaunchView, { kind: "unrecorded" | "ready" }> })
  | (SeatAt & { kind: "restore"; harness: "mcode"; launch: Extract<LaunchView, { kind: "unrecorded" }>; session: McodeSession })
  | (SeatAt & { kind: "launch"; why: string; launch: Extract<LaunchView, { kind: "needs-launcher" | "not-replayable" }> })
  | (SeatAt & { kind: "loop"; harness: LoopHarness; staleHold: boolean })
  | (SeatAt & { kind: "running"; why: string })
  | (SeatAt & { kind: "unsupported"; why: string })
  | (SeatAt & { kind: "tool"; harness: string; why: string })
  | (SeatAt & { kind: "unknown"; why: string })
  | (SeatAt & { kind: "idle"; why: string; start: Startable })
  | (SeatAt & { kind: "stopped"; why: string; start: Startable })
  | (SeatAt & { kind: "skipped"; why: string; reason: "left" | "unverified" });

export type Startable = Extract<SeatPlan, { kind: "restore" | "loop" }>;

type Choice = { kind: "start" } | { kind: "idle"; why: string } | { kind: "stopped"; why: string };

export type Chooser = (p: Startable, b: SeatRecord) => Choice;

const START: Choice = { kind: "start" };

export type ViewLaunch = (b: SeatRecord, dir: string) => LaunchView;

export type Membership = { kind: "member"; nickname?: string } | { kind: "left" } | { kind: "closed" } | { kind: "unverified"; why: string };

export type Roll = ReadonlyMap<string, { active: boolean; display?: string }> | { kind: "closed" } | string;

export function membershipIn(alias: string, roll: Roll | undefined, as: string): Membership {
  if (roll === undefined) return { kind: "unverified", why: `${alias}'s members weren't read` };
  if (typeof roll === "string") return { kind: "unverified", why: roll };
  if ("kind" in roll) return roll;
  const seat = roll.get(as);
  return seat?.active ? { kind: "member", ...(seat.display ? { nickname: seat.display } : {}) } : { kind: "left" };
}

export const nicknameOf = (m: Membership): string | undefined => (m.kind === "member" ? m.nickname : undefined);

type Placed = SeatAt & { record: SeatRecord };

function placed(cfg: Config): Placed[] {
  return Object.entries(cfg.bindings ?? {}).flatMap(([dir, v]) => (Array.isArray(v) ? v : [v]).map((record) => ({ alias: record.alias, as: record.as, dir, record })));
}

function primary(first: Placed, rest: readonly Placed[]): Placed {
  return rest.reduce((best, p) => (best.record.hold ? best : p.record.hold || (p.record.at ?? 0) > (best.record.at ?? 0) ? p : best), first);
}

function planOne(at: SeatAt, b: SeatRecord, live: (b: SeatRecord) => Liveness, view: ViewLaunch): SeatPlan {
  if (b.runner) return { ...at, kind: "running", why: "it's a headless agent: it comes back by itself when something is new for it" };
  if (b.hold && !b.hold.holder) return { ...at, kind: "unknown", why: OLDER_LOOP };
  if (b.hold && !holderGone(b.hold)) return { ...at, kind: "running", why: b.hold.up ? "another kiwi up is starting it" : "its kiwi loop holds it" };
  if (b.hold && !b.hold.up)
    return b.harness && isLoopHarness(b.harness)
      ? { ...at, kind: "loop", harness: b.harness, staleHold: true }
      : { ...at, kind: "unsupported", why: `its loop ran ${b.harness ?? "an unknown harness"}` };
  const state = live(b);
  if (state.kind === "alive") return { ...at, kind: "running", why: "its session is still running" };
  const start = startOf(at, b, view);
  return state.kind === "unknown" && start.kind !== "unsupported" && start.kind !== "tool" ? { ...at, kind: "unknown", why: state.why } : start;
}

function startOf(at: SeatAt, b: SeatRecord, view: ViewLaunch): SeatPlan {
  if (b.loop)
    return b.harness && isLoopHarness(b.harness)
      ? { ...at, kind: "loop", harness: b.harness, staleHold: false }
      : { ...at, kind: "unsupported", why: `its loop ran ${b.harness ?? "an unknown harness"}` };
  if (b.plain) return { ...at, kind: "unsupported", why: "it was joined from a plain terminal, not an agent's session" };
  if (!b.harness) return { ...at, kind: "unsupported", why: "it records no harness to start" };
  if (b.harness === "mcode") {
    const session = b.mcode;
    if (process.platform === "linux" && session && mcodeInFolder(session, at.dir)) return { ...at, kind: "restore", harness: "mcode", launch: { kind: "unrecorded", launcher: null }, session };
    return { ...at, kind: "tool", harness: b.harness, why: "MiniMax Code restore needs a saved session in this folder and a Linux tmux pane" };
  }
  if (b.harness === "claude") {
    const launch = view(b, at.dir);
    switch (launch.kind) {
      case "needs-launcher":
        return { ...at, kind: "launch", launch, why: `its launcher set ${launch.vars.join(", ")}, which kiwi up can't restore: set the command you start it with (kiwi up --set-launcher)` };
      case "not-replayable":
        return { ...at, kind: "launch", launch, why: `it was started with ${launch.flags.join(", ")}, which kiwi up doesn't replay: start it yourself in its folder` };
      case "unrecorded":
      case "ready":
        return { ...at, kind: "restore", harness: "claude", launch };
    }
  }
  return { ...at, kind: "tool", harness: b.harness, why: `kiwi up doesn't restore ${b.harness} seats yet: start it yourself in its folder` };
}

function mcodeInFolder(session: McodeSession, dir: string): boolean {
  try {
    const saved = savedMcodeSession(session);
    return saved !== null && realpathSync(saved.workspace) === realpathSync(dir);
  } catch {
    return false;
  }
}

export function planUp(cfg: Config, live: (b: SeatRecord) => Liveness, choose: Chooser = () => START, view: ViewLaunch = (b) => launchView(b, null)): SeatPlan[] {
  const groups = new Map<string, [Placed, ...Placed[]]>();
  for (const p of placed(cfg)) {
    if (!cfg.channels[p.alias]) continue;
    const key = `${p.alias}\u0000${p.as}`;
    const group = groups.get(key);
    if (group) group.push(p);
    else groups.set(key, [p]);
  }
  return [...groups.values()].map(([first, ...rest]) => {
    const { record, ...at } = primary(first, rest);
    const plan = planOne(at, record, live, view);
    if (plan.kind !== "restore" && plan.kind !== "loop") return plan;
    const chosen = choose(plan, record);
    switch (chosen.kind) {
      case "start":
        return plan;
      case "idle":
      case "stopped":
        return { alias: plan.alias, as: plan.as, dir: plan.dir, kind: chosen.kind, why: chosen.why, start: plan };
    }
  });
}

const keyOfSeat = (s: { alias: string; as: string }): string => `${s.alias}\u0000${s.as}`;

export const NO_SAMPLE = "kiwi up has no record of which seats ran before this restart (the daemon starts keeping one once this version runs)";

const clock = (at: number): string => new Date(at).toTimeString().slice(0, 5);

const stoppedWhy = (s: Pick<StoppedSeat, "at" | "why">): string => `it stopped at ${clock(s.at)}, after this computer started: ${s.why}`;

export function runningAtShutdown(seats: readonly { alias: string; as: string }[] | null, stopped: readonly StoppedSeat[] = []): Chooser {
  const ran = seats === null ? null : new Set(seats.map(keyOfSeat));
  const gone = new Map(stopped.map((s) => [keyOfSeat(s), s]));
  return (p) => {
    if (ran?.has(keyOfSeat(p))) return START;
    const s = gone.get(keyOfSeat(p));
    if (s) return { kind: "stopped", why: stoppedWhy(s) };
    return { kind: "idle", why: ran === null ? NO_SAMPLE : "it wasn't running when this computer went down" };
  };
}

export function usedSince(after: number, used: (b: SeatRecord) => number): Chooser {
  return (_p, b) => {
    const last = used(b);
    return last >= after ? START : { kind: "idle", why: `idle since ${new Date(last).toISOString().slice(0, 10)}` };
  };
}

export function dryRunLine(p: SeatPlan): string {
  const at = `${p.as} in ${p.alias} (${p.dir})`;
  switch (p.kind) {
    case "restore":
    case "loop":
      return `start    ${at}: ${printedLine(p)}`;
    case "running":
      return `running  ${at}: ${p.why}`;
    case "stopped":
      return `offer    ${at}: ${p.why}; to bring it back: ${printedLine(p.start)}`;
    case "idle":
      return `skip     ${at}: ${p.why}; to bring it back: ${printedLine(p.start)}`;
    case "launch":
    case "unsupported":
    case "tool":
    case "unknown":
    case "skipped":
      return `skip     ${at}: ${p.why}`;
  }
}

export function planJson(p: SeatPlan, before: boolean, nickname?: string): UpOutcome {
  const at = { channel: p.alias, handle: p.as, folder: p.dir, before, ...(nickname ? { nickname } : {}) };
  switch (p.kind) {
    case "restore":
      return { ...at, result: "planned", why: printedLine(p), ...launchFields(p.launch) };
    case "loop":
      return { ...at, result: "planned", why: printedLine(p) };
    case "launch":
      return { ...at, result: "skipped", why: p.why, skip: "launch", ...launchFields(p.launch) };
    case "running":
      return { ...at, result: "running", why: p.why };
    case "unsupported":
      return { ...at, result: "skipped", why: p.why, skip: "unsupported" };
    case "tool":
      return { ...at, result: "skipped", why: p.why, skip: "tool" };
    case "unknown":
      return { ...at, result: "skipped", why: p.why, skip: "unknown" };
    case "idle":
      return { ...at, result: "skipped", why: `${p.why}; to bring it back: ${printedLine(p.start)}`, skip: "idle" };
    case "stopped":
      return { ...at, result: "planned", why: printedLine(p.start), stopped: p.why };
    case "skipped":
      return { ...at, result: "skipped", why: p.why, skip: p.reason };
  }
}

function launchFields(v: LaunchView): Pick<UpOutcome, "launch" | "vars"> {
  switch (v.kind) {
    case "unrecorded":
      return { launch: "unrecorded" };
    case "ready":
      return { launch: v.checked ? "replayable" : "unchecked", ...(v.vars.length ? { vars: v.vars } : {}) };
    case "needs-launcher":
      return { launch: "needs-launcher", vars: v.vars };
    case "not-replayable":
      return { launch: "not-replayable" };
  }
}

export function withMembers(plans: readonly SeatPlan[], member: (alias: string, as: string) => Membership): SeatPlan[] {
  return plans.map((p) => {
    if (p.kind !== "restore" && p.kind !== "loop" && p.kind !== "idle" && p.kind !== "stopped" && p.kind !== "unsupported" && p.kind !== "tool" && p.kind !== "launch") return p;
    const m = member(p.alias, p.as);
    if (m.kind === "member") return p;
    const at = { alias: p.alias, as: p.as, dir: p.dir, kind: "skipped" } as const;
    switch (m.kind) {
      case "left":
        return { ...at, why: "it left the channel or was removed", reason: "left" };
      case "closed":
        return { ...at, why: "the owner closed its channel", reason: "left" };
      case "unverified":
        return { ...at, why: `its membership couldn't be checked: ${m.why}`, reason: "unverified" };
    }
  });
}
