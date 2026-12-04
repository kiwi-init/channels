import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { ChannelGone } from "@kiwi/core/client.ts";
import { parseDuration } from "@kiwi/core/format.ts";
import { omit } from "@kiwi/core/omit.ts";
import { placedWhy } from "@kiwi/core/up-outcome.ts";
import { openSession } from "../../agent.ts";
import { loadConfig, type SeatRecord } from "../../config.ts";
import { pathOf } from "../../daemon/wake.ts";
import { selfArgv } from "../../hooks/self.ts";
import { claudeAnswer, claudeSession, claudeTranscript, claudeTranscriptAt, claudeTranscriptSize } from "../../loop/claude.ts";
import { descendantsOf } from "../../loop/kimi.ts";
import { recipeFor } from "../../loop/recipes.ts";
import { processes, tmuxNow, tmuxSocket } from "../../loop/tmux.ts";
import { commandKind, loginEnvNames, loginPath, loginShell } from "../../login-shell.ts";
import { launchShell } from "../../loop/login-argv.ts";
import { procEnvNames } from "../../ancestry.ts";
import { dropTicket, hostPaneProbe, hostPaneRun, newTicket, paneFor, paneSession, pruneTickets, redeemTicket, seatPane, typedLine, typeInPane, type TypedLaunch } from "../../up/pane.ts";
import { spawn } from "node:child_process";
import { launcherWords, launchView } from "../../up/launch-record.ts";
import { updateConfig } from "../../config.ts";
import { bootId, pidAlive } from "../../pid.ts";
import { outcomeJson, outcomeLine, upAll, type Outcome } from "../../up/all.ts";
import { tmuxLauncher } from "../../up/launch.ts";
import { sessionLiveness } from "../../up/liveness.ts";
import { dryRunLine, membershipIn, nicknameOf, planJson, planUp, runningAtShutdown, usedSince, withMembers, type Chooser, type Membership, type Roll, type SeatPlan } from "../../up/plan.ts";
import { beforeThisBoot, readRunning, stoppedThisBoot, type StoppedSeat } from "../../up/running.ts";
import { forgetLaunch, forgetReport, isReportId, launchSeen, NO_ANSWER_YET, pruneReports, readReport, writeReport, type Report } from "../../up/ready.ts";
import { restoreSeat, type RestoreDeps, type Started } from "../../up/restore.ts";
import { restoreMcode } from "../../up/mcode.ts";
import { namedOnly, pickSeats, readersFor, readSelection } from "../../up/select.ts";
import { abandonReserved, keyOf, newSeatToken, reserveSeat } from "../../hold.ts";
import { randomBytes } from "node:crypto";
import { args, opt } from "../args.ts";
import { type Command, die, keepDaemon, out } from "../context.ts";

const USAGE =
  "usage: kiwi up [--dry-run] [--json] [--since 7d] [--only CHANNEL[/HANDLE]]... [--bind-timeout SECONDS] [--answer-wait SECONDS] · kiwi up --seat HANDLE [-c CHANNEL] [--pane] [--bind-timeout SECONDS] [--answer-wait SECONDS] · kiwi up --reports ID[,ID]... --json · kiwi up --set-launcher 'COMMAND' --seat HANDLE [-c CHANNEL] [--json]";
const BIND_MS = 60_000;
const ANSWER_MS = 60_000;
const REPORT_KEEP_MS = 86_400_000;
const SETTLE_MS = 15_000;
const READY_MS = 15_000;
const STOP_GRACE_MS = 5_000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function stopTree(pid: number): Promise<void> {
  const tree = [pid, ...descendantsOf(pid, processes()).map((p) => p.pid)];
  const signal = (sig: NodeJS.Signals) => {
    for (const p of tree) {
      try {
        process.kill(p, sig);
      } catch {
        // Gone already (ESRCH), or not ours to signal: nothing left to stop there.
      }
    }
  };
  signal("SIGTERM");
  const late = Date.now() + STOP_GRACE_MS;
  while (tree.some(pidAlive) && Date.now() < late) await sleep(100);
  signal("SIGKILL");
}

const tmuxBin = (): string => Bun.which(process.env.KIWI_TMUX || "tmux") ?? "tmux";

const SCAN_MS = 500;

function claudeUnder(): (root: number) => number | null {
  let scanned = 0;
  return (root) => {
    if (claudeSession(root)) return root;
    if (Date.now() - scanned < SCAN_MS) return null;
    scanned = Date.now();
    return descendantsOf(root, processes()).find((p) => claudeSession(p.pid) !== null)?.pid ?? null;
  };
}

function ownPlace(): string | null {
  const socket = tmuxSocket(process.env);
  const pane = process.env.TMUX_PANE;
  if (!socket || !pane) return null;
  return tmuxNow(socket, ["display-message", "-p", "-t", pane, "#{session_name}:#{window_index}"])?.trim() || null;
}

function detach(argv: readonly string[]): string | null {
  const [cmd, ...rest] = argv;
  if (!cmd) return "nothing to start";
  try {
    spawn(cmd, rest, { detached: true, stdio: "ignore" }).unref();
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

function seatChannel(handle: string): string | null {
  const given = opt.channel ?? process.env.KIWI_CHANNEL;
  if (given) return given;
  const cfg = loadConfig();
  const aliases = new Set(
    Object.values(cfg.bindings ?? {})
      .flatMap((v) => (Array.isArray(v) ? v : [v]))
      .filter((b) => b.as === handle && cfg.channels[b.alias])
      .map((b) => b.alias),
  );
  const [only, ...more] = aliases;
  return only && !more.length ? only : null;
}

const secondsOpt = (name: "bind-timeout" | "answer-wait", fallback: number) =>
  Effect.suspend(() => {
    const raw = opt[name];
    if (raw === undefined) return Effect.succeed(fallback);
    const seconds = Number(raw);
    return Number.isInteger(seconds) && seconds > 0 && seconds <= 3600 ? Effect.succeed(seconds * 1000) : die(`--${name} takes whole seconds, 1 to 3600; ${USAGE}`);
  });

const CLOSED: Roll = { kind: "closed" };

const closedIn = (cause: Cause.Cause<unknown>): boolean => {
  const err = Cause.squash(cause);
  return err instanceof ChannelGone && err.why === "closed";
};

const readMembers = (alias: string, handles: readonly string[]) =>
  Effect.gen(function* () {
    const ch = loadConfig().channels[alias];
    if (!ch) return `${alias} isn't a channel on this computer`;
    let why = "no agent here could read it";
    for (const as of handles) {
      const read = yield* openSession(alias, ch, as).pipe(
        Effect.flatMap((s) => s.state()),
        Effect.map(({ state }): Roll => new Map([...state.members.values()].map((m) => [m.name, { active: m.active, ...(m.display ? { display: m.display } : {}) }]))),
        Effect.catchCause((cause) => Effect.succeed(closedIn(cause) ? CLOSED : (Cause.pretty(cause).split("\n")[0] ?? "the channel couldn't be read").replace(/^Error: /, ""))),
      );
      if (typeof read !== "string") return read;
      why = read;
    }
    return why;
  });

const membership = (plans: readonly SeatPlan[]) =>
  Effect.gen(function* () {
    const asked = new Map<string, string[]>();
    const order = [...plans.filter((p) => p.kind === "running"), ...plans.filter((p) => p.kind !== "running")];
    for (const p of order) asked.set(p.alias, [...(asked.get(p.alias) ?? []), p.as]);
    const wanted = new Set(
      plans
        .filter((p) => p.kind === "restore" || p.kind === "loop" || p.kind === "idle" || p.kind === "stopped" || p.kind === "unsupported" || p.kind === "tool" || p.kind === "launch")
        .map((p) => p.alias),
    );
    const found = new Map<string, Roll>();
    for (const [alias, handles] of asked) if (wanted.has(alias)) found.set(alias, yield* readMembers(alias, handles));
    return (alias: string, as: string): Membership => membershipIn(alias, found.get(alias), as);
  });

const baselinesFor = (wanted: (b: SeatRecord) => boolean) =>
  Effect.promise(async () => {
    const dirs = Object.entries(loadConfig().bindings ?? {})
      .filter(([, v]) => (Array.isArray(v) ? v : [v]).some((b) => b.harness === "claude" && b.launch !== undefined && wanted(b)))
      .map(([dir]) => dir);
    const shell = launchShell(loginShell());
    const read = await Promise.all(dirs.map(async (dir) => [dir, await loginEnvNames(shell, dir, process.env)] as const));
    const found = new Map(read.map(([dir, names]) => [dir, names ? new Set(names) : null]));
    return (dir: string): ReadonlySet<string> | null => found.get(dir) ?? null;
  });

const lastUsed = (b: SeatRecord): number => Math.max(b.at ?? 0, b.seen ?? 0, (b.harness === "claude" && b.session ? claudeTranscriptAt(b.session) : null) ?? 0);

function chooser(since: string | undefined): Chooser | string {
  if (since !== undefined) {
    try {
      return usedSince(Date.now() - parseDuration(since) * 1000, lastUsed);
    } catch (err) {
      return `${err instanceof Error ? err.message : String(err)}; ${USAGE}`;
    }
  }
  return runningAtShutdown(ranBefore(), stoppedNow());
}

function ranBefore(): readonly { alias: string; as: string }[] | null {
  const boot = bootId();
  return boot === null ? null : (beforeThisBoot(readRunning(), boot)?.seats ?? null);
}

function stoppedNow(): readonly StoppedSeat[] {
  const boot = bootId();
  return boot === null ? [] : stoppedThisBoot(readRunning(), boot);
}

const failed = (report: string | null, why: string) =>
  Effect.suspend(() => {
    if (report) writeReport(report, { result: "failed", why });
    return die(why);
  });

const typedStart =
  (alias: string, handle: string, tickets: string[]) =>
  async (launch: TypedLaunch, token: string): Promise<Started | string> => {
    const at = seatPane(loadConfig(), alias, handle);
    const tmux = tmuxBin();
    const check = paneFor(at?.tmux, launch.dir, hostPaneProbe(tmux));
    if (check.kind === "elsewhere") return `its pane can't take it any more (${check.why}): run kiwi up again`;
    const { spot } = check;
    const ticket = newTicket(token);
    tickets.push(ticket);
    const home = process.env.KIWI_HOME;
    const run = hostPaneRun(tmux, spot.socket);
    const typed = await typeInPane(spot, typedLine({ ...launch, vars: { ...launch.vars, ...(home ? { KIWI_HOME: home } : {}) } }, spot.cwd, ticket, selfArgv()), run);
    if (typed) {
      dropTicket(ticket);
      return typed;
    }
    const session = paneSession(spot, ticket, run);
    return { place: spot.place, claude: session.claude, exited: session.exited, stop: session.stop };
  };

const oneSeat = (handle: string, bindMs: number, answerMs: number, report: string | null, pane: boolean) =>
  Effect.gen(function* () {
    const alias = seatChannel(handle);
    if (!alias) return yield* failed(report, `${handle} has a seat in several channels, or none, on this computer: pass -c CHANNEL`);
    const plans = planUp(loadConfig(), (b) => sessionLiveness(b)).filter((p) => p.alias === alias);
    const plan = plans.find((p) => p.as === handle);
    const member = (yield* membership(plans))(alias, handle);
    if (member.kind === "left") return yield* failed(report, `${handle} left ${alias} or was removed: kiwi up starts only current members`);
    if (member.kind === "closed") return yield* failed(report, `the owner closed ${alias}: kiwi up starts only current members`);
    if (member.kind === "unverified") return yield* failed(report, `${handle}'s membership in ${alias} couldn't be checked, so nothing started: ${member.why}`);
    if (plan?.kind === "running") {
      if (report) writeReport(report, { result: "running", why: plan.why });
      out(`${handle} in ${alias}: ${plan.why}; nothing started`);
      return 0;
    }
    if (plan?.kind === "tool" && plan.harness === "mcode") return yield* failed(report, plan.why);
    if (plan?.kind === "restore" && plan.harness === "mcode") {
      const bin = Bun.which("mcode") ?? Bun.which("mcode", { PATH: yield* Effect.promise(() => loginPath()) });
      if (!bin) return yield* failed(report, "mcode isn't on your login shell's PATH");
      yield* keepDaemon;
      let stopped = false;
      const stop = () => void (stopped = true);
      process.on("SIGTERM", stop);
      process.on("SIGHUP", stop);
      process.on("SIGINT", stop);
      try {
        const restored = yield* Effect.promise(() => restoreMcode(plan, bin, bindMs, () => stopped));
        if (restored.kind === "failed") return yield* failed(report, placedWhy(restored.why, restored.place));
        if (restored.kind === "running") {
          if (report) writeReport(report, { result: "running", why: restored.why });
          out(`${handle} in ${alias}: ${restored.why}`);
          return 0;
        }
        const why = `MiniMax Code resumed session ${restored.session}`;
        if (report) writeReport(report, { result: "restored", why, ...(restored.place ? { place: restored.place } : {}) });
        process.stderr.write(`kiwi up: ${handle} in ${alias}: ${placedWhy(why, restored.place ?? undefined)}\n`);
        return yield* Effect.promise(() => restored.exited);
      } finally {
        process.removeListener("SIGTERM", stop);
        process.removeListener("SIGHUP", stop);
        process.removeListener("SIGINT", stop);
      }
    }
    const recipe = recipeFor("claude");
    const bin = Bun.which(recipe.program, { PATH: process.env.PATH ?? "" }) ?? Bun.which(recipe.program, { PATH: yield* Effect.promise(() => loginPath()) });
    if (!bin) return yield* failed(report, `${recipe.program} isn't on your login shell's PATH`);
    const wrote = recipe.hooks();
    if (wrote?.kind === "wrote") process.stderr.write(`kiwi up: installed ${recipe.label}'s Kiwi hooks: ${wrote.what}\n`);
    if (wrote?.kind === "refused") process.stderr.write(`kiwi up: ${recipe.label}'s Kiwi hooks: ${wrote.why}\n`);
    yield* keepDaemon;
    const baseline = yield* baselinesFor((b) => b.alias === alias && b.as === handle);
    const stop = { asked: false };
    const asked = () => void (stop.asked = true);
    process.on("SIGTERM", asked);
    process.on("SIGHUP", asked);
    process.on("SIGINT", asked);
    const tickets: string[] = [];
    const deps: RestoreDeps = {
      shell: loginShell(),
      bin,
      answerMs,
      baseline,
      envNames: procEnvNames,
      spawn: (argv, cwd, env) => {
        const child = Bun.spawn(argv, { cwd, env, stdin: "inherit", stdout: "inherit", stderr: "inherit" });
        return { pid: child.pid, exited: child.exited };
      },
      claudeUnder: claudeUnder(),
      place: ownPlace,
      kind: (command) => commandKind(launchShell(loginShell()), command, process.env),
      pane: pane ? typedStart(alias, handle, tickets) : null,
      started: (pid) => claudeSession(pid)?.sessionId ?? null,
      seen: (token, a, as) => launchSeen(keyOf(token), a, as),
      forget: (token) => forgetLaunch(keyOf(token)),
      transcript: (session) => claudeTranscript(session),
      transcriptSize: (session) => claudeTranscriptSize(session),
      answer: (session, from, prompt) => claudeAnswer(session, from, prompt),
      status: (pid) => {
        const s = claudeSession(pid);
        return s?.status ? { status: s.status, since: s.since } : null;
      },
      waiting: () => {
        if (report) writeReport(report, { result: "waiting", why: NO_ANSWER_YET });
        process.stderr.write(`kiwi up: ${handle} in ${alias}: ${NO_ANSWER_YET}; still watching for its first answer\n`);
      },
      stop: stopTree,
      wake: async (a, as) => {
        const path = await pathOf(loadConfig(), a, as);
        return path.kind === "none" ? path.why : null;
      },
      live: (b) => sessionLiveness(b),
      sleep,
      now: () => Date.now(),
      aborted: () => stop.asked,
    };
    const restored = yield* Effect.promise(() => restoreSeat(alias, handle, bindMs, deps).finally(() => tickets.forEach(dropTicket)));
    if (report)
      writeReport(
        report,
        restored.kind === "restored"
          ? {
              result: "restored",
              why: `${restored.resumed ? "it resumed its session and answered" : "a fresh session took the seat and answered"}${restored.missing.length ? `; not restored: ${restored.missing.join(", ")}` : ""}`,
              ...(restored.missing.length ? { vars: restored.missing } : {}),
              ...(restored.place ? { place: restored.place } : {}),
            }
          : { result: restored.kind, why: restored.why, ...(restored.kind === "failed" && restored.place ? { place: restored.place } : {}) },
      );
    switch (restored.kind) {
      case "running":
        out(`${handle} in ${alias}: ${restored.why}; nothing started`);
        return 0;
      case "failed":
        return yield* die(`${handle} in ${alias} didn't come back: ${placedWhy(restored.why, restored.place)}`);
      case "restored": {
        process.stderr.write(
          `kiwi up: ${handle} in ${alias} is back in ${restored.dir}, ${restored.resumed ? "resuming" : "in a fresh"} session ${restored.session}${restored.place ? `, in ${restored.place}` : ""}\n`,
        );
        if (pane) return 0;
        process.removeListener("SIGINT", asked);
        process.on("SIGINT", () => {});
        return yield* Effect.promise(() => restored.exited);
      }
    }
  });

const settledReport = (r: Report | null): r is Report & { result: "restored" | "running" | "failed" } => r !== null && r.result !== "waiting";

const followWaiting = (waiting: readonly Extract<Outcome, { result: "waiting" }>[]) =>
  Effect.promise(async () => {
    let open = [...waiting];
    let failed = false;
    while (open.length) {
      await sleep(1_000);
      const still: typeof open = [];
      for (const w of open) {
        const r = readReport(w.report);
        if (settledReport(r)) {
          forgetReport(w.report);
          failed ||= r.result === "failed";
          out(outcomeLine({ plan: w.plan, result: r.result, why: r.why, ...(r.place ? { place: r.place } : w.place ? { place: w.place } : {}) }));
        } else still.push(w);
      }
      open = still;
    }
    return failed;
  });

const reportsNow = (ids: readonly string[]) =>
  Effect.sync(() =>
    ids.map((report) => {
      const r = readReport(report);
      return r
        ? { report, result: r.result, why: placedWhy(r.why, r.place), ...(r.vars?.length ? { vars: r.vars } : {}), ...(r.place ? { place: r.place } : {}) }
        : { report, result: "failed" as const, why: "no report for it: the seat's kiwi up ended without writing one" };
    }),
  );

const everySeat = (bindMs: number, answerMs: number) =>
  Effect.gen(function* () {
    const selection = readSelection(opt.only);
    if (typeof selection === "string") return yield* die(`${selection}; ${USAGE}`);
    const choose = chooser(opt.since);
    if (typeof choose === "string") return yield* die(choose);
    const baseline = yield* baselinesFor(() => true);
    const every = planUp(
      loadConfig(),
      (b) => sessionLiveness(b),
      choose,
      (b, dir) => launchView(b, baseline(dir)),
    );
    const picked = pickSeats(every, selection);
    if (typeof picked === "string") return yield* die(picked);
    const planned = picked.map((p) => (p.kind === "stopped" && namedOnly(selection, p) ? p.start : p));
    const tmux = Bun.which(process.env.KIWI_TMUX || "tmux");
    if (!planned.length) return out(opt.json ? JSON.stringify({ seats: [], tmux: tmux !== null }) : "no seats on this computer");
    pruneReports(Date.now() - REPORT_KEEP_MS);
    pruneTickets();
    const member = yield* membership(readersFor(every, planned));
    const plans = withMembers(planned, member);
    if (opt["dry-run"] && opt.json) {
      const ran = new Set((ranBefore() ?? []).map((s) => `${s.alias}\u0000${s.as}`));
      return out(JSON.stringify({ seats: plans.map((p) => planJson(p, ran.has(`${p.alias}\u0000${p.as}`), nicknameOf(member(p.alias, p.as)))), tmux: tmux !== null }));
    }
    if (opt["dry-run"]) {
      for (const p of plans) out(dryRunLine(p));
      return;
    }
    const launcher = tmux ? tmuxLauncher(tmux) : null;
    if (!launcher && !opt.json && plans.some((p) => p.kind === "restore" || p.kind === "loop")) out("tmux isn't installed: run each line below in its own terminal");
    const outcomes = yield* Effect.promise(() =>
      upAll(plans, launcher, selfArgv(), { bindSeconds: bindMs / 1000, answerSeconds: answerMs / 1000 }, bindMs + READY_MS + answerMs + SETTLE_MS, {
        load: loadConfig,
        sleep,
        now: () => Date.now(),
        newId: () => randomBytes(12).toString("hex"),
        report: readReport,
        forget: forgetReport,
        token: newSeatToken,
        keyOf,
        reserve: (p, token) => reserveSeat(p.alias, p.as, token, (b) => sessionLiveness(b)),
        abandon: (p, token) => void abandonReserved(p.alias, p.as, token),
        pane: (p) => {
          const at = seatPane(loadConfig(), p.alias, p.as);
          const check = paneFor(at?.tmux, at?.dir ?? p.dir, hostPaneProbe(tmux ?? "tmux"));
          return check.kind === "pane" ? { place: check.spot.place } : null;
        },
        detach,
      }),
    );
    if (opt.json) {
      out(JSON.stringify({ seats: outcomes.map(outcomeJson) }));
      return outcomes.some((o) => o.result === "failed") ? 1 : 0;
    }
    for (const o of outcomes) out(outcomeLine(o));
    const waiting = outcomes.filter((o): o is Extract<Outcome, { result: "waiting" }> => o.result === "waiting");
    const lateFailed = waiting.length ? yield* followWaiting(waiting) : false;
    return lateFailed || outcomes.some((o) => o.result === "failed") ? 1 : 0;
  });

const setLauncher = (text: string, handle: string | undefined) =>
  Effect.gen(function* () {
    if (handle === undefined) return yield* die(`--set-launcher needs --seat HANDLE; ${USAGE}`);
    const alias = seatChannel(handle);
    if (!alias) return yield* die(`${handle} has a seat in several channels, or none, on this computer: pass -c CHANNEL`);
    const clear = !text.trim();
    const words = clear ? null : launcherWords(text);
    if (!clear && !words) return yield* die("a launcher is a command and its arguments in plain words (letters, digits and @%+=:,./-_), as you type it");
    const kind = words ? yield* Effect.promise(() => commandKind(launchShell(loginShell()), words[0] ?? "", process.env)) : null;
    if (words && kind === "missing") return yield* die(`${words[0]} isn't a command, function or alias your login shell knows, so nothing was set`);
    let found = false;
    updateConfig((c) => {
      for (const [dir, v] of Object.entries(c.bindings ?? {})) {
        const seats = Array.isArray(v) ? v : [v];
        if (!seats.some((b) => b.alias === alias && b.as === handle)) continue;
        found = true;
        const next = seats.map((b) => {
          if (b.alias !== alias || b.as !== handle) return b;
          return words ? { ...b, launcher: words.join(" ") } : omit(b, "launcher");
        });
        c.bindings = { ...c.bindings, [dir]: next.length === 1 && next[0] ? next[0] : next };
      }
    });
    if (!found) return yield* die(`${handle} has no seat in ${alias} on this computer`);
    if (opt.json) return out(JSON.stringify({ channel: alias, handle, launcher: words ? words.join(" ") : null, kind }));
    return out(words ? `${handle} in ${alias} now starts with: ${words.join(" ")} (${kind ?? "unchecked"})` : `${handle} in ${alias} starts with claude again`);
  });

export const upCommands: Record<string, Command> = {
  up: () =>
    Effect.gen(function* () {
      if (args[1] !== undefined) return yield* die(USAGE);
      if (opt.redeem !== undefined) {
        const token = redeemTicket(opt.redeem);
        if (token) out(token);
        return token ? 0 : 1;
      }
      if (opt["set-launcher"] !== undefined) return yield* setLauncher(opt["set-launcher"], opt.seat);
      if (opt.reports !== undefined) {
        const ids = opt.reports.split(",").filter(Boolean);
        if (!opt.json || !ids.length || !ids.every(isReportId) || opt.seat !== undefined || opt.only !== undefined || opt["dry-run"]) return yield* die(USAGE);
        return out(JSON.stringify({ reports: yield* reportsNow(ids) }));
      }
      const bindMs = yield* secondsOpt("bind-timeout", BIND_MS);
      const answerMs = yield* secondsOpt("answer-wait", ANSWER_MS);
      if (opt.seat !== undefined) {
        if (opt["dry-run"]) return yield* die(`--dry-run plans every seat; drop --seat. ${USAGE}`);
        if (opt.only !== undefined) return yield* die(`--only picks among every seat; drop --seat. ${USAGE}`);
        const report = opt.report ?? null;
        if (report !== null && !isReportId(report)) return yield* die(USAGE);
        return yield* oneSeat(opt.seat, bindMs, answerMs, report, opt.pane === true);
      }
      return yield* everySeat(bindMs, answerMs);
    }),
};
