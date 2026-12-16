import { spawnOwned } from "./owned.ts";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { wakePath } from "@kiwi/core/wake.ts";
import { loadConfig, updateConfig, type Config, type SeatRecord } from "../src/config.ts";
import { abandonReserved, adoptReserved, bindHeldSeat, holdSeat, keyOf, reserveSeat, SEAT_TOKEN, UP_LAUNCH, type Liveness } from "../src/hold.ts";
import { answerIn, claudeAnswer, claudeArgv, claudeTranscript, claudeTranscriptSize, type ClaudeAnswer, type ClaudeStatus } from "../src/loop/claude.ts";
import { bootId, processStart } from "../src/pid.ts";
import { seatsFor } from "../src/seats.ts";
import { notAnsweringWhy, onlyArgs, placedWhy, readNotAnswering, readUpChoices, readUpOutcomes, readUpPicks, readUpReports, reportIds, unplacedWhy } from "@kiwi/core/up-outcome.ts";
import { outcomeJson, outcomeLine, upAll } from "../src/up/all.ts";
import { printedLine, seatArgv, tmuxLauncher, type Launcher } from "../src/up/launch.ts";
import { sessionLiveness, type Probe } from "../src/up/liveness.ts";
import { windowsBootTime, windowsProcessCreated } from "../src/windows-process.ts";
import { membershipIn, nicknameOf, NO_SAMPLE, planJson, planUp, runningAtShutdown, usedSince, withMembers, type SeatPlan } from "../src/up/plan.ts";
import { pickSeats, readersFor, readSelection } from "../src/up/select.ts";
import { beforeThisBoot, nextRunning, noteRunning, readRunning } from "../src/up/running.ts";
import { FRESH_PROMPT, RESUMED_PROMPT, restoreSeat, type RestoreDeps } from "../src/up/restore.ts";
import { launchView } from "../src/up/launch-record.ts";
import { readReport, writeReport, type Report } from "../src/up/ready.ts";

let home = "";
let dir = "";
const prev = { home: process.env.KIWI_HOME, token: process.env[SEAT_TOKEN], up: process.env[UP_LAUNCH] };
const children: Bun.Subprocess[] = [];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "kiwi-up-"));
  dir = join(home, "proj");
  mkdirSync(dir);
  process.env.KIWI_HOME = home;
  delete process.env[SEAT_TOKEN];
  delete process.env[UP_LAUNCH];
  updateConfig((c) => {
    c.channels.ch = { roomId: "room", ownerPk: "o", ownerXpk: "x", epoch: 0, keys: {}, relay: "http://127.0.0.1:1", code: "mc2-x" };
  });
});

afterEach(() => {
  for (const c of children.splice(0)) c.kill("SIGKILL");
  for (const [key, value] of [
    ["KIWI_HOME", prev.home],
    [SEAT_TOKEN, prev.token],
    [UP_LAUNCH, prev.up],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(home, { recursive: true, force: true });
});

const DEAD_PID = 2_000_000_000;

const seats = (): SeatRecord[] => Object.values(loadConfig().bindings ?? {}).flatMap((v) => (Array.isArray(v) ? v : [v]));
const seatOf = (as: string): SeatRecord | undefined => seats().find((b) => b.as === as);

function place(at: string, ...records: SeatRecord[]): void {
  updateConfig((c) => {
    const [only, ...more] = records;
    c.bindings = { ...c.bindings, [at]: only && !more.length ? only : records };
  });
}

const deadClaude = (as: string, session = `${as}-old`): SeatRecord => ({ alias: "ch", as, harness: "claude", session, pid: DEAD_PID, at: 1, seen: 1 });

const testLive = (b: SeatRecord): Liveness => (b.pid && b.started && processStart(b.pid) === b.started ? { kind: "alive" } : { kind: "dead" });

interface Fake {
  deps: RestoreDeps;
  spawned: { argv: string[]; cwd: string; env: Record<string, string>; pid: number }[];
  stopped: number[];
  bindAfter: { polls: number };
  transcripts: Set<string>;
  wakeWhy: { value: string | null };
  hooked: { value: boolean };
  answer: { value: ClaudeAnswer; after: number };
  status: { value: { status: ClaudeStatus; since: number | null } | null };
  waited: { count: number };
  sizes: Map<string, number>;
  asked: { session: string; from: number; prompt: string }[];
  envNow: { value: string[] | null };
}

function fake(): Fake {
  const spawned: Fake["spawned"] = [];
  const stopped: number[] = [];
  const bindAfter = { polls: 2 };
  const transcripts = new Set<string>();
  const wakeWhy: { value: string | null } = { value: null };
  const hooked = { value: true };
  const answer: Fake["answer"] = { value: { kind: "answered" }, after: 0 };
  const status: Fake["status"] = { value: null };
  const waited = { count: 0 };
  const sizes = new Map<string, number>();
  const asked: Fake["asked"] = [];
  const envNow: Fake["envNow"] = { value: null };
  let answerPolls = 0;
  const bound = new Map<string, string>();
  let clock = Date.now();
  const polls = new Map<number, number>();
  const sessions = new Map<number, string>();
  const deps: RestoreDeps = {
    shell: "/bin/sh",
    bin: "claude",
    answerMs: 60_000,
    baseline: () => null,
    envNames: () => envNow.value,
    claudeUnder: (root) => root,
    place: () => null,
    kind: async () => null,
    pane: null,
    spawn: (argv, cwd, env) => {
      const child = spawnOwned(["sleep", "30"], { stdout: "ignore", stderr: "ignore" });
      children.push(child);
      spawned.push({ argv, cwd, env, pid: child.pid });
      const resumed = argv[argv.indexOf("--resume") + 1];
      sessions.set(child.pid, argv.includes("--resume") && resumed ? resumed : `fresh-${child.pid}`);
      return { pid: child.pid, exited: child.exited };
    },
    started: (pid) => {
      const n = (polls.get(pid) ?? 0) + 1;
      polls.set(pid, n);
      const session = n > bindAfter.polls ? (sessions.get(pid) ?? null) : null;
      const env = spawned.find((r) => r.pid === pid)?.env;
      if (session && env?.[SEAT_TOKEN]) bound.set(env[SEAT_TOKEN], session);
      return session;
    },
    seen: (token) => (hooked.value ? (bound.get(token) ?? null) : null),
    forget: (token) => void bound.delete(token),
    transcript: (session) => transcripts.has(session),
    transcriptSize: (session) => sizes.get(session) ?? 0,
    answer: (session, from, prompt) => {
      asked.push({ session, from, prompt });
      answerPolls += 1;
      return answerPolls > answer.after ? answer.value : { kind: "none" };
    },
    status: () => status.value,
    waiting: () => void (waited.count += 1),
    stop: async (pid) => {
      stopped.push(pid);
      const child = children.find((c) => c.pid === pid);
      child?.kill("SIGKILL");
      await child?.exited;
    },
    wake: async () => wakeWhy.value,
    live: testLive,
    sleep: async (ms) => {
      clock += ms;
      await new Promise((r) => setTimeout(r, 1));
    },
    now: () => clock,
    aborted: () => false,
  };
  return { deps, spawned, stopped, bindAfter, transcripts, wakeWhy, hooked, answer, status, waited, sizes, asked, envNow };
}

const hookView = (who: string, env: Record<string, string>, pid?: number) => seatsFor(dir, { who: { harness: "claude", session: who, ...(pid ? { pid } : {}) }, env, claim: false }).map((b) => b.as);

test("a seat whose transcript is still there resumes that session, bound to the new process with its launch's key", async () => {
  place(dir, deadClaude("dev"));
  const f = fake();
  f.transcripts.add("dev-old");
  const r = await restoreSeat("ch", "dev", 5_000, f.deps, {});
  expect(r).toMatchObject({ kind: "restored", session: "dev-old", resumed: true, dir });
  const [run] = f.spawned;
  expect(run?.argv.slice(-5)).toEqual(["claude", "--resume", "dev-old", "--", RESUMED_PROMPT]);
  expect(run?.argv).toContain("KIWI_AS=dev");
  expect(run?.argv).toContain("KIWI_CHANNEL=ch");
  expect(run?.cwd).toBe(dir);
  expect(run?.env[UP_LAUNCH]).toBe("1");
  const seat = seatOf("dev");
  expect(seat).toMatchObject({ alias: "ch", as: "dev", harness: "claude", session: "dev-old", pid: run?.pid, started: processStart(run?.pid ?? 0) ?? "" });
  expect(seat?.upKey).toEqual(expect.any(String));
  expect(seat?.hold).toBeUndefined();
});

test("with the transcript gone, a fresh session takes the same seat: same handle, wake by hooks, found by its hooks, no new seat", async () => {
  place(dir, deadClaude("dev"));
  const f = fake();
  const before = seats().length;
  const r = await restoreSeat("ch", "dev", 5_000, f.deps, {});
  if (r.kind !== "restored") throw new Error(`not restored: ${JSON.stringify(r)}`);
  expect(r.resumed).toBe(false);
  const run = f.spawned[0];
  if (!run) throw new Error("nothing spawned");
  expect(run.argv).not.toContain("--resume");
  expect(run.argv.at(-1)).toBe(FRESH_PROMPT);
  expect(seats().length).toBe(before);
  const seat = seatOf("dev");
  expect(seat).toMatchObject({ alias: "ch", as: "dev", session: r.session, pid: run.pid });
  expect(wakePath(seat ?? null, true)).toEqual({ kind: "hooks" });
  expect(hookView(r.session, run.env, run.pid)).toEqual(["dev"]);
});

test("three Claude seats in one folder each come back as themselves, and a held seat's child never takes a neighbour", async () => {
  place(dir, deadClaude("a"), deadClaude("b"), deadClaude("c"));
  const token = "token-a";
  expect(reserveSeat("ch", "a", token, testLive).kind).toBe("held");
  expect(hookView("new-a", { [SEAT_TOKEN]: token, [UP_LAUNCH]: "1" })).toEqual(["a"]);
  updateConfig((c) => {
    c.bindings = { [dir]: [deadClaude("a"), deadClaude("b"), deadClaude("c")] };
  });
  const f = fake();
  const results = [];
  for (const as of ["a", "b", "c"]) results.push(await restoreSeat("ch", as, 5_000, f.deps, {}));
  expect(results.map((r) => r.kind)).toEqual(["restored", "restored", "restored"]);
  for (const [i, as] of ["a", "b", "c"].entries()) {
    const run = f.spawned[i];
    if (!run) throw new Error(`no run for ${as}`);
    expect(seatOf(as)).toMatchObject({ session: `fresh-${run.pid}`, pid: run.pid });
    expect(hookView(`fresh-${run.pid}`, run.env, run.pid)).toEqual([as]);
  }
});

test("a second run in the same process, while the first waits for its session, starts nothing", async () => {
  place(dir, deadClaude("dev"));
  const f = fake();
  f.bindAfter.polls = 5;
  const [first, second] = await Promise.all([restoreSeat("ch", "dev", 5_000, f.deps, {}), restoreSeat("ch", "dev", 5_000, f.deps, {})]);
  expect([first.kind, second.kind].sort()).toEqual(["restored", "running"]);
  expect(f.spawned.length).toBe(1);
});

test("a run after the window opened but before the agent bound starts nothing, and a later run finds the session running", async () => {
  place(dir, deadClaude("dev"));
  const f = fake();
  f.bindAfter.polls = 10;
  const first = restoreSeat("ch", "dev", 5_000, f.deps, {});
  await new Promise((r) => setTimeout(r, 1));
  expect(seatOf("dev")?.hold?.up).toBe(true);
  expect(await restoreSeat("ch", "dev", 5_000, f.deps, {})).toEqual({ kind: "running", why: "another kiwi up is starting it" });
  expect((await first).kind).toBe("restored");
  expect(await restoreSeat("ch", "dev", 5_000, f.deps, {})).toEqual({ kind: "running", why: "its session is still running" });
  expect(f.spawned.length).toBe(1);
});

test("two processes reserving one seat at once: exactly one holds it", async () => {
  place(dir, deadClaude("dev"));
  const script = join(home, "reserve.ts");
  const hold = resolve(import.meta.dir, "../src/hold.ts");
  writeFileSync(
    script,
    `import { reserveSeat } from ${JSON.stringify(hold)};\nconst r = reserveSeat("ch", "dev", "t-" + process.pid, () => ({ kind: "dead" }));\nawait Bun.sleep(300);\nconsole.log(r.kind);\n`,
  );
  const run = () => spawnOwned([process.execPath, script], { env: { ...process.env, KIWI_HOME: home }, stdout: "pipe", stderr: "pipe" });
  const [a, b] = [run(), run()];
  const outs = await Promise.all([a, b].map(async (p) => (await new Response(p.stdout).text()).trim()));
  expect(outs.sort()).toEqual(["held", "starting"]);
});

test("a start that never binds is stopped, leaves the record as it was, and the next run brings the seat back", async () => {
  place(dir, deadClaude("dev"));
  const before = seatOf("dev");
  const f = fake();
  f.bindAfter.polls = Number.MAX_SAFE_INTEGER;
  const r = await restoreSeat("ch", "dev", 50, f.deps, {});
  expect(r).toEqual({ kind: "failed", why: "Claude Code didn't start a session within 0s" });
  expect(f.stopped).toEqual([f.spawned[0]?.pid ?? -1]);
  expect({ ...seatOf("dev"), holds: undefined }).toEqual({ ...before, holds: undefined });
  f.bindAfter.polls = 1;
  expect((await restoreSeat("ch", "dev", 5_000, f.deps, {})).kind).toBe("restored");
});

test("after a timed-out launch, its late hooks get no seat: a fresh child, and a resumed child under the seat's own session id", async () => {
  place(dir, deadClaude("dev"));
  const f = fake();
  f.bindAfter.polls = Number.MAX_SAFE_INTEGER;
  f.transcripts.add("dev-old");
  await restoreSeat("ch", "dev", 50, f.deps, {});
  const late = f.spawned[0];
  if (!late) throw new Error("nothing spawned");
  expect(hookView("dev-old", late.env)).toEqual([]);
  expect(hookView("brand-new", late.env)).toEqual([]);
  expect(seatOf("dev")?.session).toBe("dev-old");
  f.bindAfter.polls = 1;
  const ok = await restoreSeat("ch", "dev", 5_000, f.deps, {});
  const good = f.spawned[1];
  if (ok.kind !== "restored" || !good) throw new Error("second run didn't restore");
  expect(hookView("dev-old", good.env, good.pid)).toEqual(["dev"]);
  expect(hookView("dev-old", late.env)).toEqual([]);
});

test("a session that binds but can't be woken is stopped and the seat goes back to its record before the run", async () => {
  place(dir, deadClaude("dev"));
  const before = seatOf("dev");
  const f = fake();
  f.wakeWhy.value = "Claude Code's listening hooks aren't installed";
  const r = await restoreSeat("ch", "dev", 5_000, f.deps, {});
  expect(r).toEqual({ kind: "failed", why: "the new session can't be woken: Claude Code's listening hooks aren't installed" });
  expect(f.stopped.length).toBe(1);
  expect({ ...seatOf("dev"), holds: undefined }).toEqual({ ...before, holds: undefined });
  expect(seatOf("dev")?.upKey).toBeUndefined();
});

test("a hold left by a kiwi up that died is stale: the next run takes the seat over", async () => {
  place(dir, { ...deadClaude("dev"), hold: { key: "gone", at: 1, holder: { pid: DEAD_PID, started: "x" }, up: true } });
  const f = fake();
  expect((await restoreSeat("ch", "dev", 5_000, f.deps, {})).kind).toBe("restored");
  expect(seatOf("dev")?.hold).toBeUndefined();
});

test("seats kiwi up can't start are reported by name, never started", async () => {
  place(dir, { alias: "ch", as: "rev", harness: "codex", session: "t", at: 1 }, { alias: "ch", as: "me", plain: true, at: 1 });
  const plans = planUp(loadConfig(), testLive);
  expect(plans.map((p) => [p.as, p.kind])).toEqual([
    ["rev", "tool"],
    ["me", "unsupported"],
  ]);
  expect(plans.map((p) => planJson(p, true).skip)).toEqual(["tool", "unsupported"]);
  const [rev] = plans;
  if (!rev) throw new Error("no plan for rev");
  expect(outcomeLine({ plan: rev, result: "skipped", why: "x" })).toContain("rev in ch");
  const f = fake();
  expect(await restoreSeat("ch", "rev", 5_000, f.deps, {})).toEqual({ kind: "failed", why: "kiwi up doesn't restore codex seats yet: start it yourself in its folder" });
  expect(f.spawned).toEqual([]);
});

test("loop seats restart their loop, a stale loop hold included; a live loop is left alone", () => {
  place(
    dir,
    { alias: "ch", as: "looped", harness: "codex", session: "t", pid: DEAD_PID, loop: true, at: 1 },
    { alias: "ch", as: "between", harness: "claude", hold: { key: "k", at: 1, holder: { pid: DEAD_PID, started: "x" } }, at: 1 },
    { alias: "ch", as: "live", harness: "claude", hold: { key: "k", at: 1, holder: { pid: process.pid, started: processStart(process.pid) ?? "" } }, at: 1 },
  );
  expect(planUp(loadConfig(), testLive).map((p) => [p.as, p.kind])).toEqual([
    ["looped", "loop"],
    ["between", "loop"],
    ["live", "running"],
  ]);
});

test("with no launcher, kiwi up prints one quoted line per seat and changes nothing", async () => {
  const odd = join(home, "it's here");
  mkdirSync(odd);
  place(odd, deadClaude("dev"), { alias: "ch", as: "lp", harness: "codex", loop: true, at: 1 });
  updateConfig((c) => {
    c.channels["my ch"] = { roomId: "r2", ownerPk: "o", ownerXpk: "x", epoch: 0, keys: {}, relay: "http://127.0.0.1:1", code: "mc2-y" };
    c.bindings = { ...c.bindings, [dir]: { ...deadClaude("x;y"), alias: "my ch" } };
  });
  const before = JSON.stringify(loadConfig());
  const plans = planUp(loadConfig(), testLive);
  const outcomes = await upAll(plans, null, ["kiwi"], { bindSeconds: 60, answerSeconds: 60 }, 1_000, {
    load: loadConfig,
    sleep: async () => {},
    now: () => Date.now(),
    newId: () => "0".repeat(16),
    report: () => null,
    forget: () => {},
    token: () => "t",
    keyOf: (t: string) => t,
    reserve: () => ({ kind: "held" as const, prior: [] }),
    abandon: () => {},
    pane: () => null,
    detach: () => null,
  });
  expect(outcomes.map(outcomeLine)).toEqual(["kiwi up --seat dev -c ch", `cd '${odd.replace("'", "'\\''")}' && kiwi loop --harness codex -c ch --as lp`, "kiwi up --seat 'x;y' -c 'my ch'"]);
  expect(JSON.stringify(loadConfig())).toBe(before);
  expect(plans.flatMap((p) => (p.kind === "restore" || p.kind === "loop" ? [printedLine(p)] : []))).toEqual(outcomes.map(outcomeLine));
});

test("kiwi up opens one window per seat and reports each as restored once its session takes the seat, or failed when none does", async () => {
  place(dir, deadClaude("ok"), deadClaude("stuck"));
  const opened: string[][] = [];
  const launcher: Launcher = {
    name: "tmux",
    open: (at, argv) => {
      opened.push([at.as, at.dir, ...argv]);
      return { kind: "opened", place: null };
    },
  };
  let ticks = 0;
  let ids = 0;
  const forgotten: string[] = [];
  const deps = {
    load: loadConfig,
    now: () => Date.now() + ticks * 1_000,
    sleep: async () => void ticks++,
    newId: () => String(++ids).padStart(16, "0"),
    report: (id: string): Report | null => (id === "0000000000000001" && ticks >= 1 ? { result: "restored", why: "it resumed its session" } : null),
    forget: (id: string) => void forgotten.push(id),
    token: () => "t",
    keyOf: (t: string) => t,
    reserve: () => ({ kind: "held" as const, prior: [] }),
    abandon: () => {},
    pane: () => null,
    detach: () => null,
  };
  const outcomes = await upAll(planUp(loadConfig(), testLive), launcher, ["/bin/kiwi"], { bindSeconds: 300, answerSeconds: 60 }, 10_000, deps);
  expect(opened).toEqual([
    ["ok", dir, "/bin/kiwi", "up", "--seat", "ok", "-c", "ch", "--bind-timeout", "300", "--answer-wait", "60", "--report", "0000000000000001"],
    ["stuck", dir, "/bin/kiwi", "up", "--seat", "stuck", "-c", "ch", "--bind-timeout", "300", "--answer-wait", "60", "--report", "0000000000000002"],
  ]);
  expect(forgotten).toEqual(["0000000000000001", "0000000000000002"]);
  expect(outcomes.map((o) => [o.plan.as, o.result])).toEqual([
    ["ok", "restored"],
    ["stuck", "failed"],
  ]);
});

test("the tmux launcher starts a detached kiwi session, adds windows to it after, uses the current session inside tmux, and names the window it opened", () => {
  const calls: string[][] = [];
  let has = 1;
  const run = (argv: readonly string[]) => {
    calls.push([...argv]);
    return { status: argv[1] === "has-session" ? has : 0, stdout: "@7\tkiwi:2\n", stderr: "" };
  };
  const at = { alias: "ch", as: "dev", dir: "/w" };
  expect(tmuxLauncher("tmux", {}, run).open(at, ["kiwi", "up"])).toEqual({ kind: "opened", place: "kiwi:2" });
  has = 0;
  tmuxLauncher("tmux", {}, run).open(at, ["kiwi", "up"]);
  tmuxLauncher("tmux", { TMUX: "/tmp/s,1,0" }, run).open(at, ["kiwi", "up"]);
  expect(calls.filter((c) => c[1] !== "has-session" && c[1] !== "set-option")).toEqual([
    ["tmux", "new-session", "-d", "-s", "kiwi", "-P", "-F", "#{window_id}\t#{session_name}:#{window_index}", "-c", "/w", "-n", "dev", "kiwi", "up"],
    ["tmux", "new-window", "-d", "-t", "=kiwi:", "-P", "-F", "#{window_id}\t#{session_name}:#{window_index}", "-c", "/w", "-n", "dev", "kiwi", "up"],
    ["tmux", "new-window", "-d", "-P", "-F", "#{window_id}\t#{session_name}:#{window_index}", "-c", "/w", "-n", "dev", "kiwi", "up"],
  ]);
  expect(calls).toContainEqual(["tmux", "set-option", "-w", "-t", "@7", "remain-on-exit", "failed"]);
});

test("liveness: a recorded start must match; without one, a session from before this boot is gone; other platforms say unsupported", () => {
  const probe = (over: Partial<Probe> = {}): Probe => ({ platform: "linux", alive: () => true, start: () => "boot:1", boot: () => 1_000, created: () => null, ...over });
  const seat = (over: Partial<SeatRecord>): SeatRecord => ({ alias: "ch", as: "x", harness: "claude", session: "s", pid: 42, ...over });
  expect(sessionLiveness(seat({ started: "boot:1" }), probe())).toEqual({ kind: "alive" });
  expect(sessionLiveness(seat({ started: "boot:0" }), probe())).toEqual({ kind: "dead" });
  expect(sessionLiveness(seat({ at: 500 }), probe())).toEqual({ kind: "dead" });
  expect(sessionLiveness(seat({ at: 2_000 }), probe())).toEqual({ kind: "alive" });
  expect(sessionLiveness(seat({ at: 2_000 }), probe({ alive: () => false }))).toEqual({ kind: "dead" });
  expect(sessionLiveness(seat({ at: 2_000 }), probe({ boot: () => null })).kind).toBe("unknown");
  expect(sessionLiveness(seat({ at: 2_000, started: "boot:1" }), probe({ platform: "freebsd" }))).toEqual({ kind: "unknown", why: "kiwi up can't tell whether a session still runs on freebsd" });
  expect(sessionLiveness(seat({ pid: undefined, at: 2_000 }), probe()).kind).toBe("unknown");
  expect(sessionLiveness(seat({ pid: undefined, session: undefined }), probe())).toEqual({ kind: "dead" });
});

test("liveness on Windows: a live process that started before the seat last saw it is the seat's session; a later one only reuses its number", () => {
  const probe = (over: Partial<Probe> = {}): Probe => ({ platform: "win32", alive: () => true, start: () => null, boot: () => 1_000, created: () => 1_500, ...over });
  const seat = (over: Partial<SeatRecord>): SeatRecord => ({ alias: "ch", as: "x", harness: "claude", session: "s", pid: 42, ...over });
  expect(sessionLiveness(seat({ at: 2_000, seen: 9_000 }), probe())).toEqual({ kind: "alive" });
  expect(sessionLiveness(seat({ at: 1_500 }), probe())).toEqual({ kind: "alive" });
  expect(sessionLiveness(seat({ at: 2_000, seen: 9_000 }), probe({ created: () => 5_000 }))).toEqual({ kind: "alive" });
  expect(sessionLiveness(seat({ at: 9_000, seen: 2_000 }), probe({ created: () => 5_000 }))).toEqual({ kind: "alive" });
  expect(sessionLiveness(seat({ at: 2_000, seen: 3_000 }), probe({ created: () => 5_000 }))).toEqual({ kind: "dead" });
  expect(sessionLiveness(seat({ seen: 2_000 }), probe({ created: () => 5_000 }))).toEqual({ kind: "dead" });
  expect(sessionLiveness(seat({ at: 2_000 }), probe({ alive: () => false }))).toEqual({ kind: "dead" });
  expect(sessionLiveness(seat({ at: 500 }), probe())).toEqual({ kind: "dead" });
  expect(sessionLiveness(seat({ at: 2_000 }), probe({ created: () => null })).kind).toBe("unknown");
  expect(sessionLiveness(seat({ at: 2_000 }), probe({ boot: () => null })).kind).toBe("unknown");
  expect(sessionLiveness(seat({ pid: undefined, at: 2_000 }), probe()).kind).toBe("unknown");
  expect(sessionLiveness(seat({ pid: undefined, session: undefined }), probe())).toEqual({ kind: "dead" });
});

test.skipIf(process.platform === "win32")("off Windows the Windows probes answer nothing, and Windows has no boot id for kiwi up", () => {
  expect(windowsProcessCreated(process.pid)).toBeNull();
  expect(windowsBootTime()).toBeNull();
  expect(bootId("win32")).toBeNull();
});

test("Claude's resume argv and transcript lookup", () => {
  expect(claudeArgv({ bin: "claude", resume: "abc", model: "m", prompt: "p" })).toEqual(["claude", "--resume", "abc", "--model", "m", "--", "p"]);
  const claudeHome = join(home, "claude");
  mkdirSync(join(claudeHome, "projects", "-w"), { recursive: true });
  writeFileSync(join(claudeHome, "projects", "-w", "abc.jsonl"), "");
  expect(claudeTranscript("abc", { CLAUDE_CONFIG_DIR: claudeHome })).toBe(true);
  expect(claudeTranscript("nope", { CLAUDE_CONFIG_DIR: claudeHome })).toBe(false);
  expect(claudeTranscript("../abc", { CLAUDE_CONFIG_DIR: claudeHome })).toBe(false);
});

const seat = (as: string) => ({ alias: "ch", as });

test("the running sample drops a seat only after two missed samples, so agents dying a little before the daemon still come back", () => {
  let file = nextRunning(null, "boot-1", [seat("a"), seat("b")], 1);
  file = nextRunning(file, "boot-1", [], 2);
  expect(file.seats).toEqual([seat("a"), seat("b")]);
  const rebooted = nextRunning(file, "boot-2", [], 3);
  expect(beforeThisBoot(rebooted, "boot-2")?.seats).toEqual([seat("a"), seat("b")]);
  expect(rebooted.seats).toEqual([]);
});

test("a seat stopped on purpose drops out after two samples and stays down after the restart; a stalled shutdown loses them all, as documented", () => {
  let file = nextRunning(null, "boot-1", [seat("a"), seat("b")], 1);
  file = nextRunning(file, "boot-1", [seat("a")], 2);
  file = nextRunning(file, "boot-1", [seat("a")], 3);
  expect(beforeThisBoot(nextRunning(file, "boot-2", [], 4), "boot-2")?.seats).toEqual([seat("a")]);
  file = nextRunning(file, "boot-1", [], 5);
  file = nextRunning(file, "boot-1", [], 6);
  expect(beforeThisBoot(nextRunning(file, "boot-2", [], 7), "boot-2")?.seats).toEqual([]);
});

test("kiwi up reads what ran before this boot whether or not the daemon has rotated the file yet", () => {
  noteRunning(home, "boot-1", [seat("a")]);
  expect(beforeThisBoot(readRunning(home), "boot-2")?.seats).toEqual([seat("a")]);
  noteRunning(home, "boot-2", [seat("b")]);
  expect(beforeThisBoot(readRunning(home), "boot-2")?.seats).toEqual([seat("a")]);
  expect(readRunning(home)?.seats).toEqual([seat("b")]);
});

test("only seats running at shutdown start; with no sample (first run after the upgrade) nothing starts and each seat gets its line", () => {
  place(dir, deadClaude("ran"), deadClaude("stopped"));
  const plans = planUp(loadConfig(), testLive, runningAtShutdown([seat("ran")]));
  expect(plans.map((p) => [p.as, p.kind])).toEqual([
    ["ran", "restore"],
    ["stopped", "idle"],
  ]);
  const none = planUp(loadConfig(), testLive, runningAtShutdown(null));
  expect(none.map((p) => (p.kind === "idle" ? [p.as, p.why, printedLine(p.start)] : [p.as, p.kind]))).toEqual([
    ["ran", NO_SAMPLE, "kiwi up --seat ran -c ch"],
    ["stopped", NO_SAMPLE, "kiwi up --seat stopped -c ch"],
  ]);
});

test("--since picks seats by their last use, and only current members of a channel ever start", () => {
  place(dir, { ...deadClaude("recent"), at: 5_000 }, { ...deadClaude("old"), at: 1_000 }, deadClaude("left"), deadClaude("unread"));
  const plans = planUp(
    loadConfig(),
    testLive,
    usedSince(4_000, (b) => b.at ?? 0),
  );
  expect(plans.map((p) => [p.as, p.kind])).toEqual([
    ["recent", "restore"],
    ["old", "idle"],
    ["left", "idle"],
    ["unread", "idle"],
  ]);
  const members = withMembers(planUp(loadConfig(), testLive), (_alias, as) => (as === "left" ? { kind: "left" } : as === "unread" ? { kind: "unverified", why: "relay down" } : { kind: "member" }));
  expect(members.map((p) => [p.as, p.kind, "why" in p ? p.why : ""])).toEqual([
    ["recent", "restore", ""],
    ["old", "restore", ""],
    ["left", "skipped", "it left the channel or was removed"],
    ["unread", "skipped", "its membership couldn't be checked: relay down"],
  ]);
});

test("two kiwi up runs on a dead loop: the second, planned before the first loop bound, finds its live session and starts nothing", async () => {
  place(dir, { alias: "ch", as: "lp", harness: "claude", session: "gone", pid: DEAD_PID, loop: true, at: 1 });
  const plansA = planUp(loadConfig(), testLive);
  const plansB = planUp(loadConfig(), testLive);
  const child = spawnOwned(["sleep", "30"], { stdout: "ignore", stderr: "ignore" });
  children.push(child);
  const opened: Record<string, string>[] = [];
  const launcher: Launcher = {
    name: "tmux",
    open: (_at, _argv, env = {}) => {
      opened.push({ ...env });
      const token = env[SEAT_TOKEN];
      if (!token) return { kind: "failed", why: "no token" };
      holdSeat("ch", "lp", token, Date.now(), process.pid);
      bindHeldSeat("ch", "lp", token, { harness: "claude", session: "live", pid: child.pid }, "loop");
      return { kind: "opened", place: null };
    },
  };
  let n = 0;
  const deps = {
    load: loadConfig,
    now: () => Date.now(),
    sleep: async () => {},
    newId: () => "b".repeat(16),
    report: () => null,
    forget: () => {},
    token: () => `token-${++n}`,
    keyOf: (t: string) => t,
    reserve: (p: { alias: string; as: string }, token: string) => reserveSeat(p.alias, p.as, token, sessionLiveness),
    abandon: () => {},
    pane: () => null,
    detach: () => null,
  };
  const a = await upAll(plansA, launcher, ["kiwi"], { bindSeconds: 60, answerSeconds: 60 }, 10_000, deps);
  expect(a.map((o) => o.result)).toEqual(["restored"]);
  const b = await upAll(plansB, launcher, ["kiwi"], { bindSeconds: 60, answerSeconds: 60 }, 10_000, deps);
  expect(b.map((o) => o.result)).toEqual(["running"]);
  expect(opened.length).toBe(1);
  expect(seatOf("lp")).toMatchObject({ session: "live", pid: child.pid, loop: true });
});

test("the parent waits for each seat's own report: an intermediate bind that later fails wake checks is reported failed, not restored", async () => {
  place(dir, deadClaude("dev"));
  const launcher: Launcher = { name: "tmux", open: () => ({ kind: "opened", place: null }) };
  let ticks = 0;
  const deps = {
    load: loadConfig,
    now: () => Date.now() + ticks * 1_000,
    sleep: async () => {
      ticks++;
      if (ticks === 1)
        updateConfig((c: Config) => {
          c.bindings = { [dir]: { ...deadClaude("dev"), session: "mid", upKey: "k", at: Date.now() + 5_000 } };
        });
    },
    newId: () => "a".repeat(16),
    report: (): Report | null => (ticks >= 3 ? { result: "failed", why: "the new session can't be woken: hooks missing" } : null),
    forget: () => {},
    token: () => "t",
    keyOf: (t: string) => t,
    reserve: () => ({ kind: "held" as const, prior: [] }),
    abandon: () => {},
    pane: () => null,
    detach: () => null,
  };
  const outcomes = await upAll(planUp(loadConfig(), testLive), launcher, ["kiwi"], { bindSeconds: 60, answerSeconds: 60 }, 10_000, deps);
  expect(outcomes.map((o) => (o.result === "printed" ? o.line : [o.result, o.why]))).toEqual([["failed", "the new session can't be woken: hooks missing"]]);
  expect(ticks).toBe(3);
});

test("a session whose hooks never report taking the seat is stopped and the seat goes back to its record", async () => {
  place(dir, deadClaude("dev"));
  const before = seatOf("dev");
  const f = fake();
  f.hooked.value = false;
  const r = await restoreSeat("ch", "dev", 5_000, f.deps, {});
  expect(r).toEqual({ kind: "failed", why: "the new session's hooks never reported taking the seat (kiwi hooks status)" });
  expect(f.stopped.length).toBe(1);
  expect({ ...seatOf("dev"), holds: undefined }).toEqual({ ...before, holds: undefined });
});

test("--bind-timeout reaches every seat's own kiwi up, shorter or longer than the default", () => {
  const p = { kind: "restore" as const, harness: "claude" as const, launch: { kind: "unrecorded" as const, launcher: null }, alias: "ch", as: "dev", dir };
  expect(seatArgv(["kiwi"], p, { bindSeconds: 15, report: "f".repeat(16) })).toEqual(["kiwi", "up", "--seat", "dev", "-c", "ch", "--bind-timeout", "15", "--report", "f".repeat(16)]);
  expect(seatArgv(["kiwi"], p, { bindSeconds: 600 })).toEqual(["kiwi", "up", "--seat", "dev", "-c", "ch", "--bind-timeout", "600"]);
});

test("a loop kiwi up opened adopts its own live reservation, which turns into the loop's hold", () => {
  place(dir, { alias: "ch", as: "lp", harness: "claude", session: "gone", pid: DEAD_PID, loop: true, at: 1 });
  expect(reserveSeat("ch", "lp", "t1", testLive).kind).toBe("held");
  expect(adoptReserved("ch", "lp", "t1")).toEqual({ kind: "changed", seats: 1 });
  const hold = seatOf("lp")?.hold;
  expect(hold?.up).toBeUndefined();
  expect(hold?.holder?.pid).toBe(process.pid);
  expect(seatOf("lp")?.session).toBeUndefined();
  expect(adoptReserved("ch", "lp", "t1")).toEqual({ kind: "not-held" });
});

test("after kiwi up times out, its late loop adopts nothing: not the released seat, and not a replacement's live binding", () => {
  place(dir, { alias: "ch", as: "lp", harness: "claude", session: "gone", pid: DEAD_PID, loop: true, at: 1 });
  expect(reserveSeat("ch", "lp", "old", testLive).kind).toBe("held");
  abandonReserved("ch", "lp", "old");
  const released = JSON.stringify(loadConfig().bindings);
  expect(adoptReserved("ch", "lp", "old")).toEqual({ kind: "not-held" });
  expect(JSON.stringify(loadConfig().bindings)).toBe(released);
  const child = spawnOwned(["sleep", "30"], { stdout: "ignore", stderr: "ignore" });
  children.push(child);
  expect(reserveSeat("ch", "lp", "new", testLive).kind).toBe("held");
  expect(adoptReserved("ch", "lp", "new").kind).toBe("changed");
  bindHeldSeat("ch", "lp", "new", { harness: "claude", session: "live", pid: child.pid }, "loop");
  const bound = JSON.stringify(loadConfig().bindings);
  expect(adoptReserved("ch", "lp", "old")).toEqual({ kind: "not-held" });
  expect(JSON.stringify(loadConfig().bindings)).toBe(bound);
  expect(seatOf("lp")).toMatchObject({ session: "live", pid: child.pid, loop: true });
});

test("kiwi up --json reads back on the desktop side, seat by seat, and anything else is no answer", () => {
  const plan = { kind: "restore" as const, harness: "claude" as const, launch: { kind: "unrecorded" as const, launcher: null }, alias: "ch", as: "dev", dir: "/w" };
  const json = JSON.stringify({
    seats: [outcomeJson({ plan, result: "restored", why: "it resumed its session" }), outcomeJson({ plan, result: "printed", line: "kiwi up --seat dev -c ch" }), { handle: "broken" }],
  });
  expect(readUpOutcomes(json)).toEqual([
    { channel: "ch", handle: "dev", folder: "/w", result: "restored", why: "it resumed its session" },
    { channel: "ch", handle: "dev", folder: "/w", result: "printed", why: "kiwi up --seat dev -c ch" },
  ]);
  expect(readUpOutcomes("not json")).toBeNull();
  expect(readUpOutcomes(JSON.stringify({ findings: [] }))).toBeNull();
});

const noOpen = () => ({
  load: loadConfig,
  sleep: async () => {},
  now: () => Date.now(),
  newId: () => "0".repeat(16),
  report: (): Report | null => ({ result: "restored", why: "it resumed its session" }),
  forget: () => {},
  token: () => "t",
  keyOf: (t: string) => t,
  reserve: () => ({ kind: "held" as const, prior: [] }),
  abandon: () => {},
  pane: () => null,
  detach: () => null,
});

function twoChannels(): string {
  const other = join(home, "other");
  mkdirSync(other);
  updateConfig((c) => {
    c.channels.ops = { roomId: "r2", ownerPk: "o", ownerXpk: "x", epoch: 0, keys: {}, relay: "http://127.0.0.1:1", code: "mc2-y" };
  });
  place(dir, deadClaude("a"), deadClaude("b"));
  place(other, { ...deadClaude("c"), alias: "ops" });
  return other;
}

function pickFrom(plans: SeatPlan[], given: string[] | undefined): SeatPlan[] | string {
  const selection = readSelection(given);
  return typeof selection === "string" ? selection : pickSeats(plans, selection);
}

function picked(plans: SeatPlan[], given: string[]): SeatPlan[] {
  const got = pickFrom(plans, given);
  if (typeof got === "string") throw new Error(got);
  return got;
}

const names = (got: SeatPlan[] | string) => (typeof got === "string" ? got : got.map((p) => `${p.alias}/${p.as}`));

test("--only starts only the picked seats: two channels, three seats, one picked", async () => {
  const other = twoChannels();
  const opened: string[] = [];
  const launcher: Launcher = { name: "tmux", open: (at) => (opened.push(`${at.alias}/${at.as}`), { kind: "opened", place: null }) };
  const outcomes = await upAll(picked(planUp(loadConfig(), testLive), ["ops/c"]), launcher, ["/bin/kiwi"], { bindSeconds: 60, answerSeconds: 60 }, 1_000, noOpen());
  expect(opened).toEqual(["ops/c"]);
  expect(outcomes.map((o) => [o.plan.alias, o.plan.as, o.plan.dir, o.result])).toEqual([["ops", "c", other, "restored"]]);
});

test("--only selectors are a union without duplicates, and without --only every seat is planned", () => {
  twoChannels();
  const plans = planUp(loadConfig(), testLive);
  expect(names(pickFrom(plans, ["ch", "ch/a", "ops/c"]))).toEqual(["ch/a", "ch/b", "ops/c"]);
  expect(names(pickFrom(plans, ["ch/b", "ch/b"]))).toEqual(["ch/b"]);
  expect(names(pickFrom(plans, undefined))).toEqual(["ch/a", "ch/b", "ops/c"]);
});

test("an invalid or unknown --only selector is refused before anything is planned to start", () => {
  twoChannels();
  const plans = planUp(loadConfig(), testLive);
  expect(["", "ch/", "/a", "ch/a/b", " ch", "ch/a "].map((bad) => pickFrom(plans, [bad]))).toEqual(
    ["", "ch/", "/a", "ch/a/b", " ch", "ch/a "].map((bad) => `--only takes CHANNEL or CHANNEL/HANDLE, not "${bad}"`),
  );
  expect(pickFrom(plans, ["ch/a", "nope", "ops/zz"])).toBe(`--only "nope", "ops/zz": no seat on this computer matches, so nothing started`);
});

test("a picked seat that came back since the plan was shown is reported running and never started twice", async () => {
  const other = twoChannels();
  expect(planUp(loadConfig(), testLive).find((p) => p.as === "c")?.kind).toBe("restore");
  place(other, { ...deadClaude("c"), alias: "ops", pid: process.pid, started: processStart(process.pid) ?? "" });
  const opened: string[] = [];
  const outcomes = await upAll(
    picked(planUp(loadConfig(), testLive), ["ops/c"]),
    { name: "tmux", open: (at) => (opened.push(at.as), { kind: "opened", place: null }) },
    ["/bin/kiwi"],
    { bindSeconds: 60, answerSeconds: 60 },
    1_000,
    noOpen(),
  );
  expect(opened).toEqual([]);
  expect(outcomes.map((o) => [o.plan.as, o.result])).toEqual([["c", "running"]]);
});

test("kiwi up --only refuses a bad selector, an unknown seat and --seat on the command line, starting nothing", async () => {
  twoChannels();
  const before = JSON.stringify(loadConfig());
  const run = async (...args: string[]) => {
    const p = spawnOwned(["bun", join(import.meta.dir, "../src/cli/main.ts"), "up", ...args], {
      cwd: home,
      env: { ...process.env, KIWI_HOME: home, KIWI_NO_HOOKS: "1", KIWI_TMUX: "kiwi-test-no-tmux", CLAUDE_CONFIG_DIR: join(home, "claude"), CLAUDECODE: "" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    return { code: await p.exited, out, err };
  };
  const bad = await run("--only", "ch/a/b");
  expect(bad.code).not.toBe(0);
  expect(bad.err).toContain(`--only takes CHANNEL or CHANNEL/HANDLE, not "ch/a/b"`);
  const unknown = await run("--only", "ops/zz", "--json");
  expect(unknown.code).not.toBe(0);
  expect(unknown.out).toBe("");
  expect(unknown.err).toContain(`--only "ops/zz": no seat on this computer matches, so nothing started`);
  const withSeat = await run("--seat", "a", "--only", "ch");
  expect(withSeat.code).not.toBe(0);
  expect(withSeat.err).toContain("--only picks among every seat; drop --seat");
  expect(JSON.stringify(loadConfig())).toBe(before);
}, 30_000);

test("the desktop side reads the picker's plan with tmux, and passes only well-formed picks to kiwi up --only", () => {
  const plan = { kind: "restore" as const, harness: "claude" as const, launch: { kind: "unrecorded" as const, launcher: null }, alias: "ch", as: "dev", dir: "/w" };
  const seats = [planJson(plan, true)];
  expect(readUpChoices(JSON.stringify({ seats, tmux: false }))).toEqual({
    seats: [{ channel: "ch", handle: "dev", folder: "/w", result: "planned", why: "kiwi up --seat dev -c ch", before: true, launch: "unrecorded" }],
    tmux: false,
  });
  expect(readUpChoices(JSON.stringify({ seats }))).toBeNull();
  expect(readUpChoices("not json")).toBeNull();
  expect(
    readUpPicks([
      { channel: "ch", handle: "dev" },
      { channel: "my ch", handle: "x;y" },
    ]),
  ).toEqual([
    { channel: "ch", handle: "dev" },
    { channel: "my ch", handle: "x;y" },
  ]);
  expect(onlyArgs([{ channel: "ch", handle: "dev" }])).toEqual(["--only=ch/dev"]);
  expect([[], [{ channel: "ch" }], [{ channel: "ch/x", handle: "dev" }], [{ channel: "ch", handle: " dev" }], [{ channel: "", handle: "dev" }], "ch/dev", null].map(readUpPicks)).toEqual([
    null,
    null,
    null,
    null,
    null,
    null,
    null,
  ]);
});

test("the picker's plan carries each member's nickname from the channel's roster; one who left or was removed is no member (spec #21470)", () => {
  const roll = new Map([
    ["dev", { active: true, display: "coder-one" }],
    ["ops", { active: true }],
    ["gone", { active: false, display: "old-name" }],
  ]);
  expect(membershipIn("ch", roll, "dev")).toEqual({ kind: "member", nickname: "coder-one" });
  expect(membershipIn("ch", roll, "ops")).toEqual({ kind: "member" });
  expect(membershipIn("ch", roll, "gone")).toEqual({ kind: "left" });
  expect(membershipIn("ch", roll, "never")).toEqual({ kind: "left" });
  expect(membershipIn("ch", "no agent here could read it", "dev")).toEqual({ kind: "unverified", why: "no agent here could read it" });
  expect(membershipIn("ch", undefined, "dev")).toEqual({ kind: "unverified", why: "ch's members weren't read" });
  const plan = { kind: "restore" as const, harness: "claude" as const, launch: { kind: "unrecorded" as const, launcher: null }, alias: "ch", as: "dev", dir: "/w" };
  const seats = [planJson(plan, true, nicknameOf(membershipIn("ch", roll, "dev"))), planJson({ ...plan, as: "ops" }, true, nicknameOf(membershipIn("ch", roll, "ops")))];
  expect(readUpChoices(JSON.stringify({ seats, tmux: true }))?.seats.map((s) => [s.handle, s.nickname])).toEqual([
    ["dev", "coder-one"],
    ["ops", undefined],
  ]);
  const [gone] = withMembers([{ ...plan, as: "gone" }], (alias, as) => membershipIn(alias, roll, as));
  expect(readUpChoices(JSON.stringify({ seats: [planJson(gone!, true)], tmux: true }))?.seats).toEqual([
    { channel: "ch", handle: "gone", folder: "/w", result: "skipped", why: "it left the channel or was removed", skip: "left", before: true },
  ]);
});

test("a seat in a channel the owner closed goes like a member who left, not as one whose membership couldn't be checked (T22415)", () => {
  const plan = { kind: "restore" as const, harness: "claude" as const, launch: { kind: "unrecorded" as const, launcher: null }, alias: "old", as: "dev", dir: "/w" };
  expect(membershipIn("old", { kind: "closed" }, "dev")).toEqual({ kind: "closed" });
  const [closed] = withMembers([plan], (alias, as) => membershipIn(alias, { kind: "closed" }, as));
  expect(readUpChoices(JSON.stringify({ seats: [planJson(closed!, true)], tmux: true }))?.seats).toEqual([
    { channel: "old", handle: "dev", folder: "/w", result: "skipped", why: "the owner closed its channel", skip: "left", before: true },
  ]);
});

test("--only still reads a picked channel's roster through every local seat in it: a picked seat without a usable key is checked through its neighbour", () => {
  twoChannels();
  const every = planUp(loadConfig(), testLive);
  const pickedSeats = picked(every, ["ch/a"]);
  const readers = readersFor(every, pickedSeats);
  expect(names(readers)).toEqual(["ch/a", "ch/b"]);
  const readableThrough = new Set(["b"]);
  const member = (_alias: string, as: string) =>
    readers.some((r) => readableThrough.has(r.as)) ? (as === "a" ? { kind: "member" as const } : { kind: "left" as const }) : { kind: "unverified" as const, why: "no agent here could read it" };
  expect(withMembers(pickedSeats, member).map((p) => [p.as, p.kind])).toEqual([["a", "restore"]]);
  const alone = () => (pickedSeats.some((r) => readableThrough.has(r.as)) ? { kind: "member" as const } : { kind: "unverified" as const, why: "no agent here could read it" });
  expect(withMembers(pickedSeats, alone).map((p) => [p.as, p.kind])).toEqual([["a", "skipped"]]);
  expect(names(readersFor(every, picked(every, ["ops/c"])))).toEqual(["ops/c"]);
});

test("the picker's plan decodes strictly: a malformed row or a missing tmux is no plan, an empty plan is a plan, and kiwi up --json outcomes stay lenient", () => {
  const good = { channel: "work", handle: "a", folder: "/w", result: "planned" as const, why: "kiwi up --seat a -c work" };
  expect(readUpChoices(JSON.stringify({ tmux: true, seats: [{ channel: "work", handle: "a", result: "planned" }] }))).toBeNull();
  expect(readUpChoices(JSON.stringify({ tmux: true, seats: [good, { handle: "broken" }] }))).toBeNull();
  expect(readUpChoices(JSON.stringify({ seats: [good] }))).toBeNull();
  expect(readUpChoices(JSON.stringify({ tmux: "yes", seats: [good] }))).toBeNull();
  expect(readUpChoices(JSON.stringify({ tmux: true, seats: [] }))).toEqual({ seats: [], tmux: true });
  expect(readUpChoices(JSON.stringify({ tmux: false, seats: [good] }))).toEqual({ seats: [good], tmux: false });
  expect(readUpOutcomes(JSON.stringify({ seats: [good, { handle: "broken" }] }))).toEqual([good]);
});

const entry = (type: "user" | "assistant", text: string, error = false) =>
  JSON.stringify({ type, message: { role: type, content: [{ type: "text", text }] }, ...(error ? { isApiErrorMessage: true } : {}) });

const newFormatResume = (prompt: string) => [
  JSON.stringify({ type: "api-request-blob", hash: "h1", sessionId: "s", message: { role: "user", content: [{ type: "text", text: prompt }] } }),
  JSON.stringify({ type: "api-request", sessionId: "s" }),
  JSON.stringify({ type: "last-prompt", lastPrompt: prompt, sessionId: "s" }),
  JSON.stringify({ type: "ai-title", title: "x" }),
];

const answerFrom = (model: string, text: string, error = false) =>
  JSON.stringify({ type: "assistant", message: { role: "assistant", model, content: [{ type: "text", text }] }, ...(error ? { isApiErrorMessage: true } : {}) });

test("the first answer is read from the transcript after the resume prompt: an error answer, a real one, a turn begun, nothing yet (#21470)", () => {
  const before = [entry("user", RESUMED_PROMPT), answerFrom("claude-opus-5-5", "an answer from an earlier resume")].join("\n");
  expect(answerIn(`${before}\n`, RESUMED_PROMPT)).toEqual({ kind: "answered" });
  expect(answerIn("", RESUMED_PROMPT)).toEqual({ kind: "none" });
  expect(answerIn(entry("assistant", "an answer before any prompt"), RESUMED_PROMPT)).toEqual({ kind: "none" });
  expect(answerIn(`${entry("user", RESUMED_PROMPT)}\n{"type":"assist`, RESUMED_PROMPT)).toEqual({ kind: "begun" });
  expect(answerIn([entry("user", RESUMED_PROMPT), entry("assistant", "API Error: 400 bad request\nmore detail", true)].join("\n"), RESUMED_PROMPT)).toEqual({
    kind: "error",
    line: "API Error: 400 bad request",
  });
  expect(answerIn([entry("user", FRESH_PROMPT), entry("assistant", "on it")].join("\n"), FRESH_PROMPT)).toEqual({ kind: "answered" });
  expect(answerIn([entry("user", RESUMED_PROMPT), entry("user", "[Request interrupted by user]")].join("\n"), RESUMED_PROMPT)).toEqual({ kind: "interrupted" });
});

test("the first answer is read in the newer transcript format too: the prompt in api-request-blob and last-prompt, synthetic entries are no answer (#21470)", () => {
  const resumed = newFormatResume(RESUMED_PROMPT);
  expect(answerIn(resumed.join("\n"), RESUMED_PROMPT)).toEqual({ kind: "begun" });
  expect(answerIn([...resumed, answerFrom("<synthetic>", "API Error: 401 invalid x-api-key", true)].join("\n"), RESUMED_PROMPT)).toEqual({ kind: "error", line: "API Error: 401 invalid x-api-key" });
  expect(answerIn([...resumed, answerFrom("<synthetic>", "No response requested.")].join("\n"), RESUMED_PROMPT)).toEqual({ kind: "begun" });
  expect(answerIn([...resumed, answerFrom("<synthetic>", "No response requested."), answerFrom("claude-opus-5-5", "checking kiwi status")].join("\n"), RESUMED_PROMPT)).toEqual({ kind: "answered" });
  expect(answerIn([JSON.stringify({ type: "last-prompt", lastPrompt: RESUMED_PROMPT }), answerFrom("glm-4.6", "on it")].join("\n"), RESUMED_PROMPT)).toEqual({ kind: "answered" });
  expect(answerIn([answerFrom("claude-opus-5-5", `quoting it: ${RESUMED_PROMPT}`), answerFrom("claude-opus-5-5", "more")].join("\n"), RESUMED_PROMPT)).toEqual({ kind: "none" });
});

test("an answer from before the resume never counts: only the transcript past its size at launch is read (#21470)", () => {
  const claude = join(home, "claude");
  const env = { CLAUDE_CONFIG_DIR: claude };
  mkdirSync(join(claude, "projects", "p"), { recursive: true });
  const file = join(claude, "projects", "p", "s-1.jsonl");
  writeFileSync(file, [entry("user", RESUMED_PROMPT), entry("assistant", "answered last time")].join("\n") + "\n");
  const from = claudeTranscriptSize("s-1", env);
  expect(from).toBeGreaterThan(0);
  expect(claudeAnswer("s-1", 0, RESUMED_PROMPT, env)).toEqual({ kind: "answered" });
  expect(claudeAnswer("s-1", from, RESUMED_PROMPT, env)).toEqual({ kind: "none" });
  appendFileSync(file, entry("user", RESUMED_PROMPT) + "\n");
  expect(claudeAnswer("s-1", from, RESUMED_PROMPT, env)).toEqual({ kind: "begun" });
  appendFileSync(file, entry("assistant", "back now") + "\n");
  expect(claudeAnswer("s-1", from, RESUMED_PROMPT, env)).toEqual({ kind: "answered" });
  expect(claudeTranscriptSize("nobody", env)).toBe(0);
});

test("a resumed agent is back at its first answer while its turn still runs, read past the transcript it had (#21470)", async () => {
  place(dir, deadClaude("dev"));
  const f = fake();
  f.transcripts.add("dev-old");
  f.sizes.set("dev-old", 4_321);
  f.status.value = { status: "busy", since: null };
  const r = await restoreSeat("ch", "dev", 5_000, f.deps, {});
  expect(r.kind).toBe("restored");
  expect(f.stopped).toEqual([]);
  expect(f.asked[0]).toEqual({ session: "dev-old", from: 4_321, prompt: RESUMED_PROMPT });
  expect(f.waited.count).toBe(0);
});

test("drill: a resume whose first answer is an API error is not answering; its session is stopped and the seat is free again (#21470)", async () => {
  place(dir, deadClaude("dev"));
  const before = seatOf("dev");
  const f = fake();
  f.transcripts.add("dev-old");
  f.answer.value = { kind: "error", line: "API Error: 401 invalid x-api-key" };
  const r = await restoreSeat("ch", "dev", 5_000, f.deps, {});
  expect(r).toEqual({ kind: "failed", why: `started, but it is not answering: API Error: 401 invalid x-api-key; to start it by hand: cd ${dir} && claude --resume dev-old` });
  expect(r.kind === "failed" ? readNotAnswering(r.why) : null).toEqual({ line: "API Error: 401 invalid x-api-key", byHand: `cd ${dir} && claude --resume dev-old` });
  expect(f.stopped.length).toBe(1);
  expect({ ...seatOf("dev"), holds: undefined }).toEqual({ ...before, holds: undefined });
  expect(seatOf("dev")?.upKey).toBeUndefined();
});

test("a person interrupting the first turn in the agent's window takes it over: the session is kept, not stopped as failed (#21470)", async () => {
  place(dir, deadClaude("dev"));
  const f = fake();
  f.answer.value = { kind: "interrupted" };
  f.status.value = { status: "idle", since: Number.MAX_SAFE_INTEGER };
  const r = await restoreSeat("ch", "dev", 5_000, f.deps, {});
  expect(r.kind).toBe("restored");
  expect(f.stopped).toEqual([]);
});

test("a session that reports idle before its first turn begins is not taken as failed (#21470)", async () => {
  place(dir, deadClaude("dev"));
  const f = fake();
  f.status.value = { status: "idle", since: 1 };
  f.answer.after = 5;
  const r = await restoreSeat("ch", "dev", 5_000, f.deps, {});
  expect(r.kind).toBe("restored");
  expect(f.stopped).toEqual([]);
});

test("a stale idle after the prompt is not a failure; idle written after the turn began is, and stops the session (#21470)", async () => {
  place(dir, deadClaude("dev"));
  const stale = fake();
  stale.answer.value = { kind: "begun" };
  stale.status.value = { status: "idle", since: 1 };
  stale.deps.answerMs = 300;
  const pending = restoreSeat("ch", "dev", 5_000, stale.deps, {});
  await new Promise((r) => setTimeout(r, 100));
  stale.answer.value = { kind: "answered" };
  expect((await pending).kind).toBe("restored");
  expect(stale.stopped).toEqual([]);

  place(dir, deadClaude("dev"));
  const f = fake();
  f.answer.value = { kind: "begun" };
  f.status.value = { status: "idle", since: Number.MAX_SAFE_INTEGER };
  const r = await restoreSeat("ch", "dev", 5_000, f.deps, {});
  expect(r).toEqual({ kind: "failed", why: `started, but it is not answering: its first turn ended without an answer; to start it by hand: cd ${dir} && claude` });
  expect(f.stopped.length).toBe(1);
});

test("with no answer within the wait, the seat says so once, nothing is stopped, and it is back when the answer comes (#21470)", async () => {
  place(dir, deadClaude("dev"));
  const f = fake();
  f.deps.answerMs = 1_000;
  f.answer.after = 30;
  f.status.value = { status: "busy", since: null };
  const r = await restoreSeat("ch", "dev", 5_000, f.deps, {});
  expect(r.kind).toBe("restored");
  expect(f.waited.count).toBe(1);
  expect(f.stopped).toEqual([]);
});

test("kiwi up reports a seat still waiting for its first answer with the report to follow, and keeps that report (#21470)", async () => {
  place(dir, deadClaude("dev"));
  const launcher: Launcher = { name: "tmux", open: () => ({ kind: "opened", place: null }) };
  const forgotten: string[] = [];
  const deps = {
    load: loadConfig,
    now: () => Date.now(),
    sleep: async () => {},
    newId: () => "b".repeat(16),
    report: (): Report | null => ({ result: "waiting", why: "started, no answer yet" }),
    forget: (id: string) => void forgotten.push(id),
    token: () => "t",
    keyOf: (t: string) => t,
    reserve: () => ({ kind: "held" as const, prior: [] }),
    abandon: () => {},
    pane: () => null,
    detach: () => null,
  };
  const outcomes = await upAll(planUp(loadConfig(), testLive), launcher, ["kiwi"], { bindSeconds: 60, answerSeconds: 90 }, 10_000, deps);
  expect(outcomes.map(outcomeJson)).toEqual([{ channel: "ch", handle: "dev", folder: dir, result: "waiting", why: "started, no answer yet", report: "b".repeat(16) }]);
  expect(forgotten).toEqual([]);
  expect(outcomeLine(outcomes[0]!)).toBe(`waiting  dev in ch (${dir}): started, no answer yet`);
  expect(readUpOutcomes(JSON.stringify({ seats: outcomes.map(outcomeJson) }))).toEqual(outcomes.map(outcomeJson));
  expect(
    readUpReports(
      JSON.stringify({
        reports: [
          { report: "b".repeat(16), result: "restored", why: "it resumed its session and answered" },
          { report: "nope", result: "restored", why: "x" },
        ],
      }),
    ),
  ).toEqual([{ report: "b".repeat(16), result: "restored", why: "it resumed its session and answered" }]);
  expect(readUpReports("not json")).toBeNull();
});

test("the app reads a not-answering failure's error line and hand-start command, and asks only for well-formed report ids (#21470)", () => {
  expect(readNotAnswering("started, but it is not answering: API Error: 529 overloaded; retry; to start it by hand: cd /w && claude --resume s1")).toEqual({
    line: "API Error: 529 overloaded; retry",
    byHand: "cd /w && claude --resume s1",
  });
  expect(readNotAnswering("Claude Code didn't start a session within 60s")).toBeNull();
  expect(readNotAnswering("started, but it is not answering: no command")).toBeNull();
  expect(reportIds(["b".repeat(16), "c".repeat(24)])).toEqual(["b".repeat(16), "c".repeat(24)]);
  expect(reportIds([])).toBeNull();
  expect(reportIds(["b".repeat(16), "../x"])).toBeNull();
  expect(reportIds("b".repeat(16))).toBeNull();
  expect(reportIds(Array.from({ length: 201 }, () => "b".repeat(16)))).toBeNull();
});

test("--answer-wait reaches every seat's own kiwi up", () => {
  const p = { kind: "restore" as const, harness: "claude" as const, launch: { kind: "unrecorded" as const, launcher: null }, alias: "ch", as: "dev", dir };
  expect(seatArgv(["kiwi"], p, { bindSeconds: 60, answerSeconds: 90, report: "f".repeat(16) })).toEqual([
    "kiwi",
    "up",
    "--seat",
    "dev",
    "-c",
    "ch",
    "--bind-timeout",
    "60",
    "--answer-wait",
    "90",
    "--report",
    "f".repeat(16),
  ]);
});

test("kiwi up --reports gives each report's state and keeps it, so a read lost on the way is never a failure; only a report never written is (#21470)", async () => {
  const waiting = "c".repeat(16);
  const done = "d".repeat(16);
  writeReport(waiting, { result: "waiting", why: "started, no answer yet" });
  writeReport(done, { result: "restored", why: "it resumed its session and answered" });
  const run = async (...args: string[]) => {
    const p = spawnOwned(["bun", join(import.meta.dir, "../src/cli/main.ts"), "up", ...args], {
      cwd: home,
      env: { ...process.env, KIWI_HOME: home, KIWI_NO_HOOKS: "1", KIWI_TMUX: "kiwi-test-no-tmux", CLAUDE_CONFIG_DIR: join(home, "claude"), CLAUDECODE: "" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    return { code: await p.exited, out, err };
  };
  const got = await run("--reports", `${waiting},${done}`, "--json");
  expect(got.code).toBe(0);
  expect(readUpReports(got.out)).toEqual([
    { report: waiting, result: "waiting", why: "started, no answer yet" },
    { report: done, result: "restored", why: "it resumed its session and answered" },
  ]);
  expect(readReport(waiting)).toEqual({ result: "waiting", why: "started, no answer yet" });
  const again = await run("--reports", done, "--json");
  expect(readUpReports(again.out)).toEqual([{ report: done, result: "restored", why: "it resumed its session and answered" }]);
  const never = await run("--reports", "e".repeat(16), "--json");
  expect(readUpReports(never.out)).toEqual([{ report: "e".repeat(16), result: "failed", why: "no report for it: the seat's kiwi up ended without writing one" }]);
  const bad = await run("--reports", "nope", "--json");
  expect(bad.code).not.toBe(0);
  const noJson = await run("--reports", waiting);
  expect(noJson.code).not.toBe(0);
  const badWait = await run("--seat", "dev", "--answer-wait", "0");
  expect(badWait.err).toContain("--answer-wait takes whole seconds, 1 to 3600");
});

test("a report keeps its place and the variables it couldn't restore in --reports, and the app strips the place to find the hand-start command (#21470)", async () => {
  const id = "f".repeat(16);
  const silent = notAnsweringWhy("API Error: 401", "cd /w && claude --resume s1");
  writeReport(id, { result: "failed", why: silent, place: "kiwi:3", vars: ["ANTHROPIC_BASE_URL"] });
  const p = spawnOwned(["bun", join(import.meta.dir, "../src/cli/main.ts"), "up", "--reports", id, "--json"], {
    cwd: home,
    env: { ...process.env, KIWI_HOME: home, KIWI_NO_HOOKS: "1", KIWI_TMUX: "kiwi-test-no-tmux", CLAUDE_CONFIG_DIR: join(home, "claude"), CLAUDECODE: "" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const out = await new Response(p.stdout).text();
  await p.exited;
  const [got] = readUpReports(out) ?? [];
  expect(got).toEqual({ report: id, result: "failed", why: `${silent}, in kiwi:3`, place: "kiwi:3", vars: ["ANTHROPIC_BASE_URL"] });
  expect(readNotAnswering(unplacedWhy(got?.why ?? "", got?.place))).toEqual({ line: "API Error: 401", byHand: "cd /w && claude --resume s1" });
  expect(unplacedWhy(placedWhy("it answered", "kiwi:2"), "kiwi:2")).toBe("it answered");
  expect(unplacedWhy("it answered, in kiwi:2", "kiwi:9")).toBe("it answered, in kiwi:2");
  expect(unplacedWhy("it answered", undefined)).toBe("it answered");
});

const launched = (argv: readonly string[]): string[] => argv.slice(argv.indexOf("kiwi-launch") + 1);

const wrapped = (extra: Partial<SeatRecord> = {}): SeatRecord => ({
  ...deadClaude("dev"),
  launch: { kind: "replayable", args: ["--dangerously-skip-permissions"], env: ["HOME", "PATH", "ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN"] },
  ...extra,
});

test("reproduction: a seat launched through a wrapper with a flag comes back through that wrapper with that flag, not the bare binary (#21470)", async () => {
  place(dir, wrapped({ launcher: "claude-glm" }));
  const f = fake();
  f.transcripts.add("dev-old");
  f.deps.baseline = () => new Set(["HOME", "PATH"]);
  const r = await restoreSeat("ch", "dev", 5_000, f.deps, {});
  expect(r.kind).toBe("restored");
  expect(launched(f.spawned[0]!.argv)).toEqual(["claude-glm", "--dangerously-skip-permissions", "--resume", "dev-old", "--", RESUMED_PROMPT]);
});

test("with launcher variables recorded and no launcher set, nothing starts and the row names the variables it can't restore (#21470)", async () => {
  place(dir, wrapped());
  const f = fake();
  f.transcripts.add("dev-old");
  f.deps.baseline = () => new Set(["HOME", "PATH"]);
  const r = await restoreSeat("ch", "dev", 5_000, f.deps, {});
  expect(r).toEqual({ kind: "failed", why: "its launcher set ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN, which kiwi up can't restore: set the command you start it with (kiwi up --set-launcher)" });
  expect(f.spawned).toEqual([]);
});

test("a launch kiwi up can't replay starts nothing and says which flags (#21470)", async () => {
  place(dir, { ...deadClaude("dev"), launch: { kind: "not-replayable", flags: ["--mcp-config"], env: ["HOME"] } });
  const f = fake();
  const r = await restoreSeat("ch", "dev", 5_000, f.deps, {});
  expect(r).toEqual({ kind: "failed", why: "it was started with --mcp-config, which kiwi up doesn't replay: start it yourself in its folder" });
  expect(f.spawned).toEqual([]);
});

test("a seat with no launch record resumes as today, and through a launcher once the person sets one (#21470)", async () => {
  place(dir, deadClaude("dev"));
  const f = fake();
  f.transcripts.add("dev-old");
  f.deps.baseline = () => new Set(["HOME"]);
  expect((await restoreSeat("ch", "dev", 5_000, f.deps, {})).kind).toBe("restored");
  expect(launched(f.spawned[0]!.argv)).toEqual(["claude", "--resume", "dev-old", "--", RESUMED_PROMPT]);

  place(dir, { ...deadClaude("dev"), launcher: "claude-glm --x" });
  const g = fake();
  g.transcripts.add("dev-old");
  expect((await restoreSeat("ch", "dev", 5_000, g.deps, {})).kind).toBe("restored");
  expect(launched(g.spawned[0]!.argv)).toEqual(["claude-glm", "--x", "--resume", "dev-old", "--", RESUMED_PROMPT]);
});

test("when the login shell's variables couldn't be read, the row says the launch wasn't checked, and a seat that then doesn't answer is told about --set-launcher (#21470)", async () => {
  place(dir, wrapped());
  expect(planUp(loadConfig(), testLive, undefined, (b) => launchView(b, null)).map((p) => planJson(p, true).launch)).toEqual(["unchecked"]);
  const f = fake();
  f.transcripts.add("dev-old");
  f.answer.value = { kind: "error", line: "API Error: 401 invalid x-api-key" };
  const r = await restoreSeat("ch", "dev", 5_000, f.deps, {});
  expect(r.kind).toBe("failed");
  if (r.kind === "failed") expect(r.why).toContain("its launcher wasn't checked (the login shell's variables couldn't be read): if it was started through one, set it with kiwi up --set-launcher");
});

test("after a resume, a recorded launcher variable the new session doesn't have is named (#21470)", async () => {
  place(dir, wrapped({ launcher: "claude-glm" }));
  const f = fake();
  f.transcripts.add("dev-old");
  f.deps.baseline = () => new Set(["HOME", "PATH"]);
  f.envNow.value = ["HOME", "PATH", "ANTHROPIC_BASE_URL"];
  const r = await restoreSeat("ch", "dev", 5_000, f.deps, {});
  if (r.kind !== "restored") throw new Error(`not restored: ${r.why}`);
  expect(r.missing).toEqual(["ANTHROPIC_AUTH_TOKEN"]);

  place(dir, wrapped({ launcher: "claude-glm" }));
  const launcher: Launcher = { name: "tmux", open: () => ({ kind: "opened", place: null }) };
  const deps = {
    load: loadConfig,
    now: () => Date.now(),
    sleep: async () => {},
    newId: () => "f".repeat(16),
    report: (): Report | null => ({ result: "restored", why: "it resumed its session and answered; not restored: ANTHROPIC_AUTH_TOKEN", vars: ["ANTHROPIC_AUTH_TOKEN"] }),
    forget: () => {},
    token: () => "t",
    keyOf: (t: string) => t,
    reserve: () => ({ kind: "held" as const, prior: [] }),
    abandon: () => {},
    pane: () => null,
    detach: () => null,
  };
  const outcomes = await upAll(planUp(loadConfig(), testLive), launcher, ["kiwi"], { bindSeconds: 60, answerSeconds: 60 }, 10_000, deps);
  const rows = outcomes.map(outcomeJson);
  expect(rows[0]).toMatchObject({ result: "restored", vars: ["ANTHROPIC_AUTH_TOKEN"] });
  expect(readUpOutcomes(JSON.stringify({ seats: rows }))?.[0]?.vars).toEqual(["ANTHROPIC_AUTH_TOKEN"]);
});

function typedPane(f: Fake, at = "main:2") {
  const claude = spawnOwned(["sleep", "30"], { stdout: "ignore", stderr: "ignore" });
  children.push(claude);
  const typed: { argv: readonly string[]; vars: Readonly<Record<string, string>>; dir: string; token: string }[] = [];
  const stops: number[] = [];
  let polls = 0;
  f.deps.pane = async (launch, token) => {
    typed.push({ ...launch, token });
    return {
      place: at,
      claude: () => (++polls > 2 ? claude.pid : null),
      exited: claude.exited,
      stop: async () => {
        stops.push(claude.pid);
        claude.kill("SIGKILL");
        await claude.exited;
      },
    };
  };
  f.deps.started = (pid) => (pid === claude.pid ? "dev-old" : null);
  f.deps.seen = () => "dev-old";
  return { claude, typed, stops };
}

test("an agent typed into its own pane is found by its markers, takes the seat with its own process, and is reported with the pane's place (#21470)", async () => {
  place(dir, wrapped({ launcher: "claude-glm" }));
  const f = fake();
  f.transcripts.add("dev-old");
  const p = typedPane(f);
  const r = await restoreSeat("ch", "dev", 5_000, f.deps, {});
  expect(r).toMatchObject({ kind: "restored", session: "dev-old", resumed: true, dir, place: "main:2" });
  expect(f.spawned).toEqual([]);
  expect(p.typed.map((t) => [t.argv, t.vars, t.dir])).toEqual([
    [["claude-glm", "--dangerously-skip-permissions", "--resume", "dev-old", "--", RESUMED_PROMPT], { KIWI_CHANNEL: "ch", KIWI_AS: "dev" }, dir],
  ]);
  expect(seatOf("dev")).toMatchObject({ session: "dev-old", pid: p.claude.pid, upKey: keyOf(p.typed[0]!.token) });
  expect(seatOf("dev")?.hold).toBeUndefined();
  expect(p.stops).toEqual([]);
});

test("drill in a pane: a typed agent whose first answer is an error is stopped the same way, the seat is free again, and the row names its pane (#21470)", async () => {
  place(dir, deadClaude("dev"));
  const before = seatOf("dev");
  const f = fake();
  f.transcripts.add("dev-old");
  f.answer.value = { kind: "error", line: "API Error: 401 invalid x-api-key" };
  const p = typedPane(f);
  const r = await restoreSeat("ch", "dev", 5_000, f.deps, {});
  expect(r).toEqual({ kind: "failed", why: `started, but it is not answering: API Error: 401 invalid x-api-key; to start it by hand: cd ${dir} && claude --resume dev-old`, place: "main:2" });
  expect(p.stops).toEqual([p.claude.pid]);
  expect(seatOf("dev")).toEqual(before);
});

test("a pane that can't take the start any more starts nothing and frees the reservation (#21470)", async () => {
  place(dir, deadClaude("dev"));
  const before = seatOf("dev");
  const f = fake();
  f.deps.pane = async () => "its pane can't take it any more (its pane main:2 is running vim): run kiwi up again";
  const r = await restoreSeat("ch", "dev", 5_000, f.deps, {});
  expect(r).toEqual({ kind: "failed", why: "its pane can't take it any more (its pane main:2 is running vim): run kiwi up again" });
  expect(f.spawned).toEqual([]);
  if (!before) throw new Error("no seat before the run");
  expect(seatOf("dev")).toEqual({ ...before, holds: 1 });
  expect(seatOf("dev")?.hold).toBeUndefined();
});

test("a launcher the start path can't run is refused by its kind and nothing starts; in its own pane an alias runs (#21470, box 6)", async () => {
  place(dir, wrapped({ launcher: "cg" }));
  const before = seatOf("dev");
  const f = fake();
  f.transcripts.add("dev-old");
  f.deps.kind = async () => "alias";
  const r = await restoreSeat("ch", "dev", 5_000, f.deps, {});
  expect(r).toEqual({
    kind: "failed",
    why: "its launcher cg is an alias, which runs only when kiwi up types it into the agent's own pane, and that pane can't take it now: make it a script on your PATH",
  });
  expect(f.spawned).toEqual([]);
  expect(seatOf("dev")).toEqual(before);
  f.deps.shell = "/bin/bash";
  f.deps.kind = async () => "function";
  const fn = await restoreSeat("ch", "dev", 5_000, f.deps, {});
  expect(fn.kind === "failed" && fn.why).toContain("its launcher cg is a bash function");
  f.deps.shell = "/usr/bin/zsh";
  expect((await restoreSeat("ch", "dev", 5_000, f.deps, {})).kind).toBe("restored");
  expect(launched(f.spawned[0]!.argv)[0]).toBe("cg");

  place(dir, wrapped({ launcher: "cg" }));
  const g = fake();
  g.transcripts.add("dev-old");
  g.deps.kind = async () => "alias";
  const p = typedPane(g);
  expect((await restoreSeat("ch", "dev", 5_000, g.deps, {})).kind).toBe("restored");
  expect(p.typed[0]?.argv[0]).toBe("cg");
});

test("a launcher that runs Claude Code as its child: the session is found under it, and missing names are read from Claude's own process (#21470, #21727)", async () => {
  place(dir, wrapped({ launcher: "claude-glm" }));
  const f = fake();
  f.transcripts.add("dev-old");
  f.deps.baseline = () => new Set(["HOME", "PATH"]);
  const claude = spawnOwned(["sleep", "30"], { stdout: "ignore", stderr: "ignore" });
  children.push(claude);
  f.deps.claudeUnder = () => claude.pid;
  f.deps.started = (pid) => (pid === claude.pid ? "dev-old" : null);
  f.deps.seen = () => "dev-old";
  const read: number[] = [];
  f.deps.envNames = (pid) => (read.push(pid), ["HOME", "PATH", "ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN"]);
  const r = await restoreSeat("ch", "dev", 5_000, f.deps, {});
  if (r.kind !== "restored") throw new Error(`not restored: ${r.why}`);
  expect(r.missing).toEqual([]);
  expect(read).toEqual([claude.pid]);
  expect(seatOf("dev")?.pid).toBe(claude.pid);
});
