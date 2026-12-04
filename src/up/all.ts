import { placedWhy, type UpOutcome } from "@kiwi/core/up-outcome.ts";
import type { Config, SeatRecord } from "../config.ts";
import { printedLine, seatArgv, type Launcher, type Opened } from "./launch.ts";
import type { SeatPlan, Startable } from "./plan.ts";
import type { Report } from "./ready.ts";
import { SEAT_TOKEN, UP_LOOP, type Reservation } from "../hold.ts";

export type Outcome =
  | { plan: SeatPlan; result: "restored" | "running" | "failed" | "skipped"; why: string; vars?: string[]; place?: string }
  | { plan: Startable; result: "waiting"; why: string; report: string; place?: string }
  | { plan: Startable; result: "printed"; line: string };

export interface UpDeps {
  load: () => Config;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  newId: () => string;
  report: (id: string) => Report | null;
  forget: (id: string) => void;
  token: () => string;
  keyOf: (token: string) => string;
  reserve: (p: Startable, token: string) => Reservation;
  abandon: (p: Startable, token: string) => void;
  pane: (p: Extract<Startable, { kind: "restore" }>) => { place: string } | null;
  detach: (argv: readonly string[]) => string | null;
}

const POLL_MS = 500;

function recordsOf(cfg: Config, p: SeatPlan): SeatRecord[] {
  return Object.values(cfg.bindings ?? {})
    .flatMap((v) => (Array.isArray(v) ? v : [v]))
    .filter((b) => b.alias === p.alias && b.as === p.as);
}

type Pending = { plan: Startable; at: number; id: string; token: string | null; place: string | null };

function settled(cfg: Config, w: Pending, deps: UpDeps): Outcome | null {
  if (w.plan.kind === "loop") {
    const key = w.token === null ? null : deps.keyOf(w.token);
    const back = recordsOf(cfg, w.plan).some((b) => (b.hold && !b.hold.up && b.hold.key === key) || (b.loop && !b.hold && (b.at ?? 0) >= w.at));
    return back ? { plan: w.plan, result: "restored", why: "its kiwi loop runs again" } : null;
  }
  const r = deps.report(w.id);
  if (!r) return null;
  const place = r.place ?? w.place;
  const at = place ? { place } : {};
  return r.result === "waiting"
    ? { plan: w.plan, result: "waiting", why: r.why, report: w.id, ...at }
    : { plan: w.plan, result: r.result, why: r.why, ...(r.vars?.length ? { vars: r.vars } : {}), ...at };
}

export async function upAll(
  plans: readonly SeatPlan[],
  launcher: Launcher | null,
  kiwi: readonly string[],
  run: { bindSeconds: number; answerSeconds: number },
  waitMs: number,
  deps: UpDeps,
): Promise<Outcome[]> {
  const done = new Map<SeatPlan, Outcome>();
  const pending: Pending[] = [];
  for (const plan of plans) {
    switch (plan.kind) {
      case "running":
        done.set(plan, { plan, result: "running", why: plan.why });
        break;
      case "unsupported":
      case "tool":
      case "unknown":
      case "skipped":
      case "launch":
        done.set(plan, { plan, result: "skipped", why: plan.why });
        break;
      case "idle":
      case "stopped":
        done.set(plan, { plan, result: "skipped", why: `${plan.why}; to bring it back: ${printedLine(plan.start)}` });
        break;
      case "restore":
      case "loop": {
        if (!launcher) {
          done.set(plan, { plan, result: "printed", line: printedLine(plan) });
          break;
        }
        const at = deps.now();
        const id = deps.newId();
        const token = plan.kind === "loop" ? deps.token() : null;
        const reserved = token === null ? null : deps.reserve(plan, token);
        if (reserved && reserved.kind !== "held") {
          done.set(
            plan,
            reserved.kind === "running" || reserved.kind === "starting"
              ? { plan, result: "running", why: "another kiwi up or loop has it" }
              : { plan, result: "skipped", why: reserved.kind === "unknown" ? reserved.why : "its seat is gone" },
          );
          break;
        }
        const spot = plan.kind === "restore" && plan.harness === "claude" ? deps.pane(plan) : null;
        const argv = seatArgv(kiwi, plan, { ...run, report: id, ...(spot ? { pane: true } : {}) });
        const opened: Opened = spot ? detached(spot.place, deps.detach(argv)) : launcher.open(plan, argv, token === null ? {} : { [SEAT_TOKEN]: token, [UP_LOOP]: "1" });
        if (opened.kind === "failed") {
          if (token !== null) deps.abandon(plan, token);
          done.set(plan, { plan, result: "failed", why: spot ? opened.why : `${launcher.name} didn't open its window: ${opened.why}` });
        } else pending.push({ plan, at, id, token, place: opened.place });
        break;
      }
    }
  }
  const deadline = deps.now() + waitMs;
  let open = pending;
  while (open.length) {
    const cfg = deps.load();
    for (const w of open) {
      const outcome = settled(cfg, w, deps);
      if (outcome) done.set(w.plan, outcome);
    }
    open = open.filter((w) => !done.has(w.plan));
    if (!open.length) break;
    if (deps.now() >= deadline) {
      for (const w of open) if (w.token !== null) deps.abandon(w.plan, w.token);
      for (const w of open)
        done.set(w.plan, {
          plan: w.plan,
          result: "failed",
          why: `it didn't come back within ${Math.round(waitMs / 1000)}s; ${w.place ? `${w.place} shows why` : `its ${launcher?.name ?? ""} window (${w.plan.as}) shows why`}`,
          ...(w.place ? { place: w.place } : {}),
        });
      break;
    }
    await deps.sleep(POLL_MS);
  }
  for (const w of pending) if (done.get(w.plan)?.result !== "waiting") deps.forget(w.id);
  return plans.flatMap((p) => {
    const outcome = done.get(p);
    return outcome ? [outcome] : [];
  });
}

function detached(place: string, failed: string | null): Opened {
  return failed === null ? { kind: "opened", place } : { kind: "failed", why: `kiwi up couldn't start typing into its pane ${place}: ${failed}` };
}

export function outcomeJson(o: Outcome): UpOutcome {
  const at = { channel: o.plan.alias, handle: o.plan.as, folder: o.plan.dir };
  if (o.result === "printed") return { ...at, result: "printed", why: o.line };
  const where = o.place ? { place: o.place } : {};
  if (o.result === "waiting") return { ...at, result: "waiting", why: placedWhy(o.why, o.place), report: o.report, ...where };
  return { ...at, result: o.result, why: placedWhy(o.why, o.place), ...(o.vars?.length ? { vars: o.vars } : {}), ...where };
}

export function outcomeLine(o: Outcome): string {
  const seat = `${o.plan.as} in ${o.plan.alias} (${o.plan.dir})`;
  return o.result === "printed" ? o.line : `${o.result.padEnd(8)} ${seat}: ${placedWhy(o.why, o.place)}`;
}
