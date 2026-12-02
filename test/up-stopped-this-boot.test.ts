import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readUpChoices } from "@kiwi/core/up-outcome.ts";
import { loadConfig, updateConfig, type SeatRecord } from "../src/config.ts";
import type { Liveness } from "../src/hold.ts";
import { processStart } from "../src/pid.ts";
import { dryRunLine, NO_SAMPLE, planJson, planUp, runningAtShutdown, type SeatPlan } from "../src/up/plan.ts";
import { beforeThisBoot, nextRunning, readRunning, SHORT_BOOT_MS, stoppedThisBoot, type RunningSeat } from "../src/up/running.ts";
import { goneWhy } from "../src/up/sample.ts";
import { namedOnly, readSelection } from "../src/up/select.ts";

let home = "";
let dir = "";
const prev = process.env.KIWI_HOME;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "kiwi-up-stopped-"));
  dir = join(home, "proj");
  mkdirSync(dir);
  process.env.KIWI_HOME = home;
  updateConfig((c) => {
    c.channels.ch = { roomId: "room", ownerPk: "o", ownerXpk: "x", epoch: 0, keys: {}, relay: "http://127.0.0.1:1", code: "mc2-x" };
  });
});

afterEach(() => {
  if (prev === undefined) delete process.env.KIWI_HOME;
  else process.env.KIWI_HOME = prev;
  rmSync(home, { recursive: true, force: true });
});

const DEAD_PID = 2_000_000_000;
const MIN = 60_000;
const seat = (as: string): RunningSeat => ({ alias: "ch", as });
const deadClaude = (as: string): SeatRecord => ({ alias: "ch", as, harness: "claude", session: `${as}-old`, pid: DEAD_PID, at: 1, seen: 1 });
const liveClaude = (as: string): SeatRecord => ({ ...deadClaude(as), pid: process.pid, started: processStart(process.pid) ?? "" });
const testLive = (b: SeatRecord): Liveness => (b.pid && b.started && processStart(b.pid) === b.started ? { kind: "alive" } : { kind: "dead" });

function place(...records: SeatRecord[]): void {
  updateConfig((c) => {
    c.bindings = { ...c.bindings, [dir]: records };
  });
}

const plansFor = (file: ReturnType<typeof nextRunning>, boot: string): SeatPlan[] =>
  planUp(loadConfig(), testLive, runningAtShutdown(beforeThisBoot(file, boot)?.seats ?? null, stoppedThisBoot(file, boot)));

const kinds = (plans: readonly SeatPlan[]) => plans.map((p) => [p.as, p.kind]);

describe("Bring agents back offers a seat that stopped this boot, and a short boot keeps the record (#2782)", () => {
  test("a seat seen alive this boot and gone since is offered, with when and why it stopped, not refused as 'wasn't running'", () => {
    place(deadClaude("keeper"), deadClaude("hedgehog"));
    let file = nextRunning(null, "boot-0", [seat("keeper")], 0);
    file = nextRunning(file, "boot-0", [seat("keeper")], 30 * MIN);
    file = nextRunning(file, "boot-1", [seat("keeper"), seat("hedgehog")], 31 * MIN);
    const goneAt = new Date(2026, 11, 2, 14, 5).getTime();
    file = nextRunning(file, "boot-1", [seat("keeper")], goneAt - MIN, () => "its session's process ended");
    file = nextRunning(file, "boot-1", [seat("keeper")], goneAt, () => "its session's process ended");
    expect(stoppedThisBoot(file, "boot-1")).toEqual([{ alias: "ch", as: "hedgehog", at: goneAt, why: "its session's process ended" }]);
    const plans = plansFor(file, "boot-1");
    expect(kinds(plans)).toEqual([
      ["keeper", "restore"],
      ["hedgehog", "stopped"],
    ]);
    const hedgehog = plans[1];
    expect(hedgehog?.kind === "stopped" ? hedgehog.why : "").toBe("it stopped at 14:05, after this computer started: its session's process ended");
    expect(stoppedThisBoot(file, "boot-2")).toEqual([]);
    expect(beforeThisBoot(nextRunning(file, "boot-2", [], goneAt + MIN), "boot-2")?.seats).toEqual([seat("keeper")]);
  });

  test("a 75-second boot with one seat doesn't replace the record of the boot before it; an empty boot doesn't either; a full one does", () => {
    place(deadClaude("a"), deadClaude("b"), deadClaude("c"));
    let file = nextRunning(null, "boot-0", [seat("a"), seat("b"), seat("c")], 0);
    file = nextRunning(file, "boot-0", [seat("a"), seat("b"), seat("c")], 60 * MIN);
    file = nextRunning(file, "boot-1", [seat("a")], 61 * MIN);
    file = nextRunning(file, "boot-1", [seat("a")], 61 * MIN + 75_000);
    file = nextRunning(file, "boot-2", [], 70 * MIN);
    expect(beforeThisBoot(file, "boot-2")?.seats).toEqual([seat("a"), seat("b"), seat("c")]);
    expect(kinds(plansFor(file, "boot-2"))).toEqual([
      ["a", "restore"],
      ["b", "restore"],
      ["c", "restore"],
    ]);
    file = nextRunning(file, "boot-2", [], 70 * MIN + SHORT_BOOT_MS + 1);
    file = nextRunning(file, "boot-3", [], 90 * MIN);
    expect(beforeThisBoot(file, "boot-3")?.seats).toEqual([seat("a"), seat("b"), seat("c")]);
    file = nextRunning(file, "boot-3", [seat("b")], 90 * MIN + 1);
    file = nextRunning(file, "boot-3", [seat("b")], 90 * MIN + SHORT_BOOT_MS);
    file = nextRunning(file, "boot-4", [], 100 * MIN);
    expect(beforeThisBoot(file, "boot-4")?.seats).toEqual([seat("b")]);
  });

  test("a short boot adds the seats it saw to the record it keeps, so none of them is lost", () => {
    let file = nextRunning(null, "boot-0", [seat("a")], 0);
    file = nextRunning(file, "boot-0", [seat("a")], 30 * MIN);
    file = nextRunning(file, "boot-1", [seat("new")], 31 * MIN);
    file = nextRunning(file, "boot-2", [], 32 * MIN);
    expect(beforeThisBoot(file, "boot-2")?.seats).toEqual([seat("a"), seat("new")]);
  });

  test("a running seat is never offered, even when the record says it stopped this boot; coming back takes it off the stopped list", () => {
    place(liveClaude("back"));
    let file = nextRunning(null, "boot-1", [seat("back")], 0);
    file = nextRunning(file, "boot-1", [], MIN);
    file = nextRunning(file, "boot-1", [], 2 * MIN);
    expect(stoppedThisBoot(file, "boot-1").map((s) => s.as)).toEqual(["back"]);
    expect(kinds(plansFor(file, "boot-1"))).toEqual([["back", "running"]]);
    file = nextRunning(file, "boot-1", [seat("back")], 3 * MIN);
    expect(stoppedThisBoot(file, "boot-1")).toEqual([]);
  });

  test("with no record from before this boot, a seat that stopped this boot is still offered and the rest keep the no-sample line", () => {
    place(deadClaude("gone"), deadClaude("never"));
    let file = nextRunning(null, "boot-1", [seat("gone")], 0);
    file = nextRunning(file, "boot-1", [], MIN);
    file = nextRunning(file, "boot-1", [], 2 * MIN);
    const plans = plansFor(file, "boot-1");
    expect(kinds(plans)).toEqual([
      ["gone", "stopped"],
      ["never", "idle"],
    ]);
    expect(plans[1]?.kind === "idle" ? plans[1].why : "").toBe(NO_SAMPLE);
  });

  test("kiwi up --dry-run and the app's list say the same: offered, startable, and not counted as running before the restart", () => {
    place(deadClaude("ran"), deadClaude("stopped"), liveClaude("live"));
    const plans = planUp(loadConfig(), testLive, runningAtShutdown([seat("ran")], [{ ...seat("stopped"), at: new Date(2026, 11, 2, 9, 30).getTime(), why: "its session's process ended" }]));
    expect(plans.map(dryRunLine)).toEqual([
      `start    ran in ch (${dir}): kiwi up --seat ran -c ch`,
      `offer    stopped in ch (${dir}): it stopped at 09:30, after this computer started: its session's process ended; to bring it back: kiwi up --seat stopped -c ch`,
      `running  live in ch (${dir}): its session is still running`,
    ]);
    const app = readUpChoices(JSON.stringify({ seats: plans.map((p) => planJson(p, p.as === "ran")), tmux: true }));
    expect(app?.seats.map((s) => [s.handle, s.result, s.before, s.stopped ?? null])).toEqual([
      ["ran", "planned", true, null],
      ["stopped", "planned", false, "it stopped at 09:30, after this computer started: its session's process ended"],
      ["live", "running", false, null],
    ]);
  });

  test("only naming the seat with --only starts a seat that stopped this boot; a whole-channel --only leaves it offered", () => {
    place(deadClaude("stopped"));
    const [plan] = planUp(loadConfig(), testLive, runningAtShutdown([], [{ ...seat("stopped"), at: 0, why: "its session's process ended" }]));
    if (!plan) throw new Error("no plan");
    const named = readSelection(["ch/stopped"]);
    const channel = readSelection(["ch"]);
    if (typeof named === "string" || typeof channel === "string") throw new Error("bad selection");
    expect([namedOnly(named, plan), namedOnly(channel, plan), namedOnly({ kind: "every" }, plan)]).toEqual([true, false, false]);
  });

  test("the stopped reason says what Kiwi knows: the process ended, or the seat no longer names a session", () => {
    place(deadClaude("crashed"), { alias: "ch", as: "released", harness: "claude", at: 1 });
    const cfg = loadConfig();
    expect([goneWhy(cfg, seat("crashed")), goneWhy(cfg, seat("released")), goneWhy(cfg, seat("nobody"))]).toEqual([
      "its session's process ended",
      "its seat no longer names a session (it was released)",
      "its seat is no longer on this computer",
    ]);
  });

  test("a record written before this version, with no start time or stopped list, still reads", () => {
    writeFileSync(join(home, "running.json"), JSON.stringify({ boot: "boot-1", at: 5, seats: [seat("a")], misses: {} }));
    const file = readRunning(home);
    expect([file?.since, file?.stopped, beforeThisBoot(file, "boot-2")?.seats]).toEqual([5, [], [seat("a")]]);
  });
});
