import * as Effect from "effect/Effect";
import { mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { areasOfRoles, isFull, isRoleName, roleForAreas, prefFor, ranked, readRoute, roleModels, rolesOf, ROUTE_FACT, type RoleModel, type RolePref } from "@kiwi/core/roles.ts";
import { harnessId } from "@kiwi/core/outcomes.ts";
import { detectCard } from "../../card.ts";
import { isSpawnHarness, spawnHarnessFlag, spawnHarnessWords, type SpawnHarness } from "@kiwi/core/spawn-harnesses.ts";
import { taskAreas } from "@kiwi/core/routing.ts";
import { freeAgents, fullyTrusted, isPerson, newRoomId, parseTaskId, specTasks, taskId, type ChannelState, type Reaches } from "@kiwi/core/state.ts";
import { cleanNeeds, fits, missingFor } from "@kiwi/core/needs.ts";
import { COMMIT_RE } from "@kiwi/core/agent-start.ts";
import { agentsRoot, removeWorktree, underAgents } from "../../headless/worktrees.ts";
import { forkBranch, forkKickoff, forkName, forkPoint, forkSeats, specOfRoom } from "@kiwi/core/fork.ts";
import { turnsOf } from "@kiwi/core/turns.ts";
import { findRoom, specRoomId } from "@kiwi/core/state/rooms.ts";
import { home, loadConfig } from "../../config.ts";
import { loginPath } from "../../login-shell.ts";
import { loadMachine } from "../../machine.ts";
import type { Identity } from "@kiwi/core/identity.ts";
import { mintInvite } from "@kiwi/core/invite.ts";
import { decodeJoinCode } from "@kiwi/core/crypto.ts";
import { agentLog, detach, readRunners, stopRunner } from "../../headless/registry.ts";
import { forgetSpawned, noteSpawned, spawnedHere } from "../../headless/spawned.ts";
import { endedKey, isEnded } from "@kiwi/core/finished.ts";
import { reachesOf } from "@kiwi/core/format.ts";
import { HEADLESS, SEAT_TOKEN } from "../../hold.ts";
import { selfArgv } from "../../hooks/self.ts";
import { SESSION_MARKERS } from "../../loop/login-argv.ts";
import { pickFrom } from "@kiwi/core/kits.ts";
import { kitFor } from "../../headless/kits.ts";
import { PROVIDERS, whichProgram } from "../../headless/providers.ts";
import { word } from "../../up/launch.ts";
import { args, opt } from "../args.ts";
import { type Command, die, NAME_RE, out, session } from "../context.ts";
import { newHandle } from "./join.ts";
import { JOIN_FIRST } from "./run.ts";
import { tooBroad } from "../../seats.ts";
import { UNPINNED_MODEL } from "../../card.ts";

const USAGE = `usage: kiwi spawn [--role ROLE [--new] | --task T7] [--harness ${spawnHarnessFlag()}] [--model ID] [--effort LEVEL] [--nick NAME] [--folder DIR] [--timeout 90s] [--json] · from the app: kiwi spawn --code CODE --as HANDLE --folder DIR [--at COMMIT] [--invite TOKEN] [--harness H] [--model ID] [--nick NAME] [--json]`;
const WAIT_MS = 90_000;
const END_WAIT_MS = 5_000;
const POLL_MS = 1_500;

export interface SpawnPlan {
  alias?: string;
  invite?: string;
  relay?: string;
  code: string;
  handle: string;
  nick?: string;
  pref: RolePref;
}

/** The two steps a spawned agent runs: join its seat, then run in it. Plain words, not quoted. */
function spawnSteps(kiwi: readonly string[], p: SpawnPlan): { join: string[]; run: string[] } {
  const join = [
    ...kiwi,
    "join",
    p.code,
    "--as",
    p.handle,
    "--harness",
    p.pref.harness,
    "--timeout",
    "10m",
    ...(p.invite ? ["--invite", p.invite] : []),
    ...(p.relay ? ["--relay", p.relay] : []),
    ...(p.nick ? ["--nick", p.nick] : []),
    "--model",
    p.pref.model ?? UNPINNED_MODEL,
  ];
  const run = [
    ...kiwi,
    "run",
    "--harness",
    p.pref.harness,
    ...(p.alias ? ["-c", p.alias] : ["--code", p.code]),
    "--as",
    p.handle,
    ...(p.pref.model ? ["--model", p.pref.model] : []),
    ...(p.pref.effort ? ["--effort", p.pref.effort] : []),
  ];
  return { join, run };
}

/** The session markers a spawned agent must not inherit from the coordinator's session. */
const UNSET = SESSION_MARKERS.filter((k) => !k.startsWith("KIWI_") || k === HEADLESS);

export function spawnScript(kiwi: readonly string[], p: SpawnPlan): string {
  const { join, run } = spawnSteps(kiwi, p);
  const clean = UNSET.flatMap((k) => ["-u", k]);
  return `env ${clean.join(" ")} ${join.map(word).join(" ")} && exec env ${clean.join(" ")} ${run.map(word).join(" ")}`;
}

/**
 * What to start for a spawned agent. POSIX: /bin/sh runs the join, then execs the run.
 * Windows starts `kiwi run` itself, with no shell between: a cmd.exe there left kiwi on a
 * console of its own, where its output never reached the log. The run does the join first
 * (JOIN_FIRST), and the markers are taken out of the environment instead of `env -u`.
 */
export function spawnArgv(kiwi: readonly string[], p: SpawnPlan, platform: NodeJS.Platform = process.platform): { argv: string[]; env: Record<string, string> } {
  if (platform !== "win32") return { argv: ["/bin/sh", "-c", spawnScript(kiwi, p)], env: {} };
  const { join, run } = spawnSteps(kiwi, p);
  return { argv: run, env: { [JOIN_FIRST]: JSON.stringify(join) } };
}

/** The spawned agent's environment: on Windows the markers come out here. */
export function spawnEnv(env: Record<string, string | undefined>, platform: NodeJS.Platform = process.platform): Record<string, string | undefined> {
  if (platform !== "win32") return env;
  const lower = new Set(UNSET.map((k) => k.toLowerCase()));
  // Windows names are case-blind: the inherited "Path" would shadow the PATH set here.
  return Object.fromEntries(Object.entries(env).filter(([k]) => !lower.has(k.toLowerCase()) && (k === "PATH" || k.toLowerCase() !== "path")));
}

export function chosenPref(roles: ReturnType<typeof rolesOf>, role: string | undefined, given: { harness?: string; model?: string; effort?: string }): RolePref | string {
  if (given.harness !== undefined && !isSpawnHarness(given.harness)) return `--harness takes ${spawnHarnessWords()}, not ${given.harness}`;
  const set = prefFor(roles, role);
  const base = given.harness ? { harness: given.harness } : (set ?? { harness: "claude" as const });
  const pref: RolePref = {
    harness: base.harness,
    ...((given.model ?? (given.harness ? undefined : base.model)) ? { model: given.model ?? base.model } : {}),
    ...((given.effort ?? (given.harness ? undefined : base.effort)) ? { effort: given.effort ?? base.effort } : {}),
  };
  const withNeeds = set?.needs?.length ? { ...pref, needs: set.needs } : pref;
  if (given.harness || given.model || given.effort || !set) return withNeeds;
  return { ...withNeeds, ...(set.priority ? { priority: set.priority } : {}), ...(set.max ? { max: set.max } : {}), ...(set.more?.length ? { more: set.more } : {}) };
}

export function loadOf(state: Pick<ChannelState, "members" | "lead">): (m: RoleModel) => number {
  const running = [...state.members.values()]
    .filter((x) => x.active && !isPerson(x) && x.kind !== "computer" && x.name !== state.lead)
    .map((x) => ({ harness: harnessId(x.runs?.harness ?? x.card?.harness ?? ""), model: x.runs?.model ?? x.card?.model }));
  return (m) => running.filter((r) => r.harness === m.harness && (!m.model || r.model === m.model)).length;
}

const asPref = (m: RoleModel, needs?: readonly string[]): RolePref => ({
  harness: m.harness,
  ...(m.model ? { model: m.model } : {}),
  ...(m.effort ? { effort: m.effort } : {}),
  ...(needs?.length ? { needs: [...needs] } : {}),
});

export function pickModels(pref: RolePref, installed: (h: SpawnHarness) => boolean, load: (m: RoleModel) => number): RolePref[] {
  const models = roleModels(pref);
  if (models.length === 1 && !models[0]!.max) return installed(pref.harness) ? [asPref(pref, pref.needs)] : [];
  return ranked(models, (x) => installed(x.harness), load).map((m) => asPref(m, pref.needs));
}

export const pickModel = (pref: RolePref, installed: (h: SpawnHarness) => boolean, load: (m: RoleModel) => number): RolePref | null => pickModels(pref, installed, load)[0] ?? null;

const modelWords = (m: RoleModel): string => `${PROVIDERS[m.harness].label}${m.model ? ` ${m.model}` : ""}`;

export function fullModels(pref: RolePref, installed: (h: SpawnHarness) => boolean, load: (m: RoleModel) => number): string[] {
  return roleModels(pref)
    .filter((m) => installed(m.harness) && isFull(m, load(m)))
    .map((m) => `${modelWords(m)} (${load(m)} of ${m.max} running)`);
}

type Routed = { free?: string; busy: string[]; gone: string[] };

export function routedFor(state: Pick<ChannelState, "facts" | "members" | "tasks" | "lead">, role: string, reaches: Reaches): Routed {
  const free = new Set(freeAgents(state, reaches));
  const busy: string[] = [];
  const gone: string[] = [];
  for (const name of readRoute(state.facts.get(`${ROUTE_FACT}${role}`)?.value ?? "")) {
    const m = state.members.get(name);
    if (!m?.active || isPerson(m) || m.kind === "computer" || name === state.lead) continue;
    if (free.has(name)) return { free: name, busy, gone };
    (isEnded(state, name) || !reaches(name) ? gone : busy).push(name);
  }
  return { busy, gone };
}

export function routeLine(role: string, { busy, gone }: Routed): string | undefined {
  const passed = (names: string[], why: string) => (names.length ? [`${listed(names.map((n) => `@${n}`))} ${names.length === 1 ? "is" : "are"} routed for ${role} but ${why}`] : []);
  const parts = [...passed(busy, "busy"), ...passed(gone, "ended or can't be reached")];
  return parts.length ? `${parts.join("; ")}, so a new agent starts` : undefined;
}

export function worktree(from: string, dir: string, branch: string, base?: string): { dir: string } | { why: string } | null {
  const top = Bun.spawnSync(["git", "-C", from, "rev-parse", "--show-toplevel"], { stdout: "pipe", stderr: "pipe" });
  if (top.exitCode !== 0) return null;
  const add = Bun.spawnSync(["git", "-C", top.stdout.toString().trim(), "worktree", "add", "-b", branch, dir, ...(base ? [base] : [])], { stdout: "pipe", stderr: "pipe" });
  if (add.exitCode === 0) return { dir };
  const said = add.stderr
    .toString()
    .trim()
    .replace(/^fatal: /gm, "");
  return { why: `git couldn't make ${branch}'s worktree in ${dir}${said ? `: ${said}` : ""}` };
}

const EARLY_MS = 2_500;
const TAIL_LINES = 6;

const wholeFolder = (dir: string): string => `${dir} is too broad for an agent to work in (the home folder or the disk's root): pick the project's own folder`;

export function earlyEnd(handle: string, log: string): string {
  let tail = "";
  try {
    tail = readFileSync(log, "utf8").trim().split("\n").slice(-TAIL_LINES).join("\n");
  } catch {
    // No log to read: the message still says where it would be.
  }
  return `${handle} stopped as soon as it started${tail ? `:\n${tail}\n` : ". "}Its log is ${log}`;
}

const CARRIED = ["KIWI_HOME", "KIWI_RELAY", "KIWI_SOURCE_HOOKS"] as const;

export const carried = (env: Record<string, string | undefined>): Record<string, string> => Object.fromEntries(CARRIED.flatMap((k) => (env[k] ? [[k, env[k]]] : [])));

const sleep = (ms: number) => Effect.promise(() => new Promise<void>((r) => setTimeout(r, ms)));

const found = (harness: SpawnHarness) => Effect.promise(async () => whichProgram(harness, [process.env.PATH ?? "", await loginPath()]));

const signedInvite = (roomId: string, handle: string, signer: Identity | null) =>
  Effect.promise(async () => {
    const by = signer ?? loadMachine()?.identity;
    return by ? await mintInvite(by, roomId, { handle }) : undefined;
  });

interface Launch {
  code: string;
  relay?: string;
  alias?: string;
  handle: string;
  dir: string;
  nick?: string;
  role?: string;
  invite?: string;
  pref: RolePref;
  load?: (m: RoleModel) => number;
}

const launchOne = (asked: Launch, chosen: RolePref, bin: string) =>
  Effect.gen(function* () {
    const { label } = PROVIDERS[chosen.harness];
    const kit = yield* Effect.promise(() => kitFor(chosen.harness, bin));
    const { picked, note } = pickFrom(kit, label, chosen);
    const l: Launch = { ...asked, pref: { harness: chosen.harness, ...picked } };
    mkdirSync(l.dir, { recursive: true });
    const log = agentLog(l.handle);
    const how = spawnArgv(selfArgv(), {
      ...(l.alias ? { alias: l.alias } : {}),
      code: l.code,
      handle: l.handle,
      pref: l.pref,
      ...(l.nick ? { nick: l.nick } : {}),
      ...(l.invite ? { invite: l.invite } : {}),
      ...(l.relay ? { relay: l.relay } : {}),
    });
    const inherited = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== SEAT_TOKEN && k !== HEADLESS && k !== "KIWI_CHANNEL" && k !== "KIWI_AS"));
    let ended: number | null | undefined;
    const pid = detach(
      how.argv,
      l.dir,
      log,
      spawnEnv({
        ...inherited,
        ...carried(process.env),
        PATH: [process.env.PATH, yield* Effect.promise(() => loginPath())].filter(Boolean).join(delimiter),
        KIWI_AS: l.handle,
        KIWI_ROLE: l.role ?? "",
        ...(l.alias ? { KIWI_CHANNEL: l.alias } : {}),
        KIWI_HARNESS: "",
        ...how.env,
      }),
      (code) => (ended = code),
    );
    if (pid === null) return { failed: `couldn't start ${l.handle}: see ${log}`, l };
    yield* sleep(EARLY_MS);
    if (ended !== undefined) return { failed: earlyEnd(l.handle, log), l };
    return { log, l, ...(note ? { note } : {}) };
  });

const launch = (asked: Launch) =>
  Effect.gen(function* () {
    const bins = new Map<SpawnHarness, string | null>();
    for (const m of roleModels(asked.pref)) if (!bins.has(m.harness)) bins.set(m.harness, yield* found(m.harness));
    const installed = (h: SpawnHarness) => !!bins.get(h);
    const load = asked.load ?? (() => 0);
    const order = pickModels(asked.pref, installed, load);
    const named = [...bins.keys()].map((h) => PROVIDERS[h].programs.join(" or "));
    if (!order.length) {
      const full = fullModels(asked.pref, installed, load);
      if (full.length) return yield* die(`every model for this role is at its limit: ${listed(full)}. Raise a max= in the role, or wait for one to finish`);
      return yield* die(named.length === 1 ? `${named[0]} isn't installed on this computer` : `none of ${named.join(", ")} is installed on this computer`);
    }
    const skipped: string[] = [];
    for (const [i, chosen] of order.entries()) {
      const tried = yield* launchOne(asked, chosen, bins.get(chosen.harness)!);
      if (tried.failed === undefined) {
        const fell = skipped.length ? `${listed(skipped)} stopped as soon as ${skipped.length === 1 ? "it" : "they"} started, so ${modelWords(chosen)} took over` : undefined;
        const note = [fell, tried.note].filter(Boolean).join("\n");
        return { log: tried.log, l: tried.l, ...(note ? { note } : {}) };
      }
      if (i === order.length - 1) return yield* die(skipped.length ? `${listed(skipped)} and then ${modelWords(chosen)} stopped as soon as they started. ${tried.failed}` : tried.failed);
      skipped.push(modelWords(chosen));
    }
    return yield* die(`couldn't start ${asked.handle}`);
  });

const said = (l: Launch, place: string | null): string =>
  `starting ${l.handle}${l.nick ? ` (${l.nick})` : ""}: ${PROVIDERS[l.pref.harness].label}${l.pref.model ? ` ${l.pref.model}` : ""}${l.pref.effort ? `, ${l.pref.effort} effort` : ""}, in ${l.dir}${place ? `; its log is ${place}` : ""}`;

const given = () => ({ ...(opt.harness ? { harness: opt.harness } : {}), ...(opt.model ? { model: opt.model } : {}), ...(opt.effort ? { effort: opt.effort } : {}) });

const fromApp = Effect.gen(function* () {
  const code = opt.code!.trim();
  try {
    decodeJoinCode(code);
  } catch {
    return yield* die("--code takes the project's join code (mc2-…)");
  }
  if (!opt.as || !NAME_RE.test(opt.as)) return yield* die(`--as takes the agent's handle; ${USAGE}`);
  if (!opt.folder) return yield* die(`--folder takes where the agent works; ${USAGE}`);
  const pref = chosenPref(new Map(), undefined, given());
  if (typeof pref === "string") return yield* die(pref);
  const folder = resolve(opt.folder.replace(/^~(?=$|\/)/, homedir()));
  if (tooBroad(folder)) return yield* die(wholeFolder(folder));
  if (opt.at !== undefined && !COMMIT_RE.test(opt.at)) return yield* die("--at takes the commit to fork from (7 to 40 hex characters)");
  const fork = opt.at === undefined ? null : worktree(folder, join(home(), "agents", "forks", opt.as), forkBranch(opt.as), opt.at);
  if (opt.at !== undefined && !fork) return yield* die(`${folder} isn't in a git repository, so there's no commit to fork from`);
  if (fork && "why" in fork) return yield* die(fork.why);
  const l: Launch = {
    code,
    handle: opt.as,
    dir: fork?.dir ?? folder,
    pref,
    ...(opt.nick?.trim() ? { nick: opt.nick.trim() } : {}),
    ...(opt.invite ? { invite: opt.invite } : {}),
    ...(opt.relay ? { relay: opt.relay } : {}),
  };
  const started = yield* launch(l);
  out(
    opt.json
      ? JSON.stringify({ handle: l.handle, dir: l.dir, place: started.log, ...(fork ? { branch: forkBranch(l.handle) } : {}), ...(started.note ? { note: started.note } : {}) })
      : [started.note, said(started.l, started.log)].filter(Boolean).join("\n"),
  );
});

const INVITE_USAGE = "usage: kiwi invite --needs xcode,gpu [--task T7] [--nick NAME] [--force]";

const listed = (words: readonly string[]): string => (words.length < 2 ? (words[0] ?? "") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`);

function joinLine(kiwi: string, p: { code: string; invite: string; nick: string; relay?: string }): string {
  return [kiwi, "join", p.code, "--invite", p.invite, ...(p.relay ? ["--relay", p.relay] : []), "--nick", p.nick].map(word).join(" ");
}

function needStep(task: number, missing: readonly string[], join: string) {
  const need = `a machine with ${listed(missing)}`;
  return {
    body: `${taskId(task)} needs ${need}, and no agent here has it`,
    step: {
      why: `${taskId(task)} can only be done on ${need}`,
      needsPerson: "only a person can reach a machine Kiwi isn't on yet",
      do: [`Share this command with someone whose machine has ${listed(missing)}, or run it on one of yours. It joins an agent to this project there.`],
      run: [join],
    },
  };
}

const invite = Effect.gen(function* () {
  if (args[1] !== undefined) return yield* die(INVITE_USAGE);
  const needs = cleanNeeds(opt.needs ?? "");
  if (!needs.length) return yield* die(`${INVITE_USAGE}: say what the agent's machine needs, like --needs xcode`);
  const s = yield* session();
  const { state } = yield* s.state();
  const me = state.members.get(s.me);
  if (!me || (!isPerson(me) && state.lead !== s.me)) return yield* die(`only the coordinator (${state.lead ?? "no lead yet"}) or a person invites agents to ${s.alias}`);
  const task = opt.task === undefined ? undefined : (parseTaskId(opt.task) ?? (yield* die(`"${opt.task}" isn't a task id (like T12)`)));
  if (task !== undefined && !state.tasks.has(task)) return yield* die(`no task ${taskId(task)} in ${s.alias}`);
  const missing = missingFor(state, needs);
  if (!missing.length && !opt.force) {
    const who = [...state.members.values()].find((m) => m.active && !isPerson(m) && m.kind !== "computer" && fits(m.card, needs).ok)?.name;
    return out(`@${who} already has ${listed(needs)}${task !== undefined ? `: kiwi task assign ${taskId(task)} ${who}` : ""} (--force invites one more anyway)`);
  }
  const wanted = missing.length ? missing : needs;
  const ch = loadConfig().channels[s.alias];
  if (!ch?.code) return yield* die(`${s.alias} has no join code on this computer`);
  const handle = newHandle([...state.members.keys()], []);
  const nick = opt.nick?.trim() || `${wanted[0]!.charAt(0).toUpperCase()}${wanted[0]!.slice(1)} agent`;
  const token = yield* signedInvite(ch.roomId, handle, state.lead === s.me || me.owner ? s.identity : null);
  if (!token) return yield* die("this computer can't sign an invite: it isn't paired, and you aren't the coordinator or the owner");
  const join = joinLine("kiwi", { code: ch.code, invite: token, nick, ...(ch.relay ? { relay: ch.relay } : {}) });
  if (task === undefined || isPerson(me)) return out(`Share this with someone whose machine has ${listed(wanted)}; they run it there and join as @${handle}:\n${join}`);
  const { body, step } = needStep(task, wanted, join);
  const { seq, to } = yield* s.escalate(body, undefined, undefined, { task, holds: [task], step });
  out(`#${seq} asks ${to.join(" and ")} for a machine with ${listed(wanted)}, holding ${taskId(task)} in Needs you. The agent joins as @${handle}.`);
});

const FORK_USAGE = "usage: kiwi fork ROOM [--at TIME] [--commit SHA] [--harness H] [--model ID] [--effort LEVEL] [--folder DIR] [--json] (ROOM: spec:12, 12 for spec #12, or a room's name)";

export function forkTime(given: string | undefined, now: number): number | null {
  if (given === undefined) return now;
  const n = /^\d+$/.test(given) ? Number(given) : Date.parse(given);
  return Number.isSafeInteger(n) && n >= 0 && n <= now ? n : null;
}

const fork = Effect.gen(function* () {
  const target = args[1];
  if (!target || args[2] !== undefined) return yield* die(FORK_USAGE);
  const s = yield* session();
  const { state, messages } = yield* s.state();
  const me = state.members.get(s.me);
  if (!me || (!me.owner && !fullyTrusted(me)))
    return yield* die(`only the owner or a person they fully trust makes rooms in ${s.alias}, so only they fork one: ask them, or use Fork from here on the spec's timeline in the app`);
  const room = /^\d+$/.test(target) ? state.rooms.get(specRoomId(Number(target))) : findRoom(state, target);
  if (!room) return yield* die(`no room ${target} in ${s.alias}`);
  const at = forkTime(opt.at, Date.now());
  if (at === null) return yield* die(`--at takes a time that has passed, like 2026-12-09T14:30 or a ms timestamp; ${FORK_USAGE}`);
  const ask = specOfRoom(room.id);
  const point =
    ask === null
      ? null
      : forkPoint(
          turnsOf(messages),
          forkSeats(
            specTasks(state, ask).map((t) => t.owner),
            state.lead,
          ),
          at,
        );
  const commit = opt.commit ?? point?.commit ?? null;
  if (!commit) return yield* die(`no commit was recorded in #${room.name} before then: pass --commit SHA`);
  if (!COMMIT_RE.test(commit)) return yield* die("--commit takes a commit hash (7 to 40 hex characters)");
  const ch = loadConfig().channels[s.alias];
  if (!ch?.code) return yield* die(`${s.alias} has no join code on this computer`);
  const pref = chosenPref(rolesOf(state.facts), undefined, given());
  if (typeof pref === "string") return yield* die(pref);
  const handle = newHandle([...state.members.keys()], []);
  const tree = worktree(resolve(opt.folder ?? process.cwd()), join(home(), "agents", "forks", handle), forkBranch(handle), commit);
  if (!tree) return yield* die(`${opt.folder ?? process.cwd()} isn't in a git repository: run kiwi fork from the repo, or pass --folder`);
  if ("why" in tree) return yield* die(tree.why);
  const made = { id: newRoomId(), name: forkName(state.rooms.values(), room.name) };
  yield* s.forkRoom(made, { room: room.id, at }, room.name);
  const invite = yield* signedInvite(ch.roomId, handle, state.lead === s.me || me.owner ? s.identity : null);
  const started = yield* launch({
    code: ch.code,
    ...(ch.relay ? { relay: ch.relay } : {}),
    alias: s.alias,
    handle,
    dir: tree.dir,
    pref,
    load: loadOf(state),
    nick: "Fork",
    ...(invite ? { invite } : {}),
  });
  yield* s.send(forkKickoff({ handle, room: room.name, at, commit, branch: forkBranch(handle), ...(ask !== null ? { ask } : {}) }), { room: made.id });
  if (opt.json) return out(JSON.stringify({ room: made.id, name: made.name, handle, commit, branch: forkBranch(handle), dir: tree.dir, place: started.log }));
  out([started.note, `#${made.name} forks #${room.name} at ${new Date(at).toISOString()}, from ${commit.slice(0, 12)}.`, said(started.l, started.log)].filter(Boolean).join("\n"));
});

const END_USAGE = 'usage: kiwi end NAME "why" (the coordinator, for an agent it spawned once its work is done)';

function unpushed(dir: string): string | null {
  const git = (...a: string[]) => Bun.spawnSync(["git", "-C", dir, ...a], { stdout: "pipe", stderr: "pipe" });
  if (git("rev-parse", "--is-inside-work-tree").exitCode !== 0) return null;
  const dirty = git("status", "--porcelain").stdout.toString().trim();
  if (dirty) return `uncommitted changes (${dirty.split("\n").length} ${dirty.includes("\n") ? "files" : "file"})`;
  if (!git("remote").stdout.toString().trim()) return null;
  const ahead = git("log", "--oneline", "HEAD", "--not", "--remotes").stdout.toString().trim();
  if (!ahead) return null;
  const n = ahead.split("\n").length;
  return `${n} ${n === 1 ? "commit" : "commits"} no remote has`;
}

const end = Effect.gen(function* () {
  const name = args[1]?.replace(/^@/, "");
  const why = args.slice(2).join(" ").trim();
  if (!name || !why) return yield* die(END_USAGE);
  const s = yield* session();
  const { state } = yield* s.state();
  if (state.lead !== s.me) return yield* die(`only the coordinator (${state.lead ?? "no lead yet"}) ends agents in ${s.alias}`);
  if (!spawnedHere(s.alias).includes(name)) return yield* die(`@${name} wasn't spawned on demand from this computer, so it isn't yours to end: a person invited or started it`);
  const entry = readRunners().find((e) => e.alias === s.alias && e.as === name);
  const left = entry ? unpushed(entry.dir) : null;
  if (entry && left) return yield* die(`@${name} has ${left} in ${entry.dir}: ask it to push first (kiwi send --to @${name} "push your work and say when it's up"), then end it`);
  const how = yield* Effect.promise(() => stopRunner(loadConfig(), s.alias, name, END_WAIT_MS, true));
  // An agent still finishing its turn keeps its folder: the daemon's sweep removes it once it's idle.
  const removal = entry && how !== "stopping" && underAgents(entry.dir) ? removeWorktree(entry.dir) : null;
  forgetSpawned(s.alias, name);
  yield* s.setFact(endedKey(name), why);
  yield* s.send(`Ended @${name}: ${why}`);
  out(how === "stopping" ? `@${name} ends as soon as its turn does: ${why}` : `ended @${name}: ${why}`);
  if (entry && removal && !removal.removed) out(`its folder ${entry.dir} stays (${removal.why}); the daemon's sweep removes it once it's idle`);
  else if (entry && how !== "stopping" && !removal) out(`its folder ${entry.dir} stays: it isn't under ${agentsRoot()}`);
  else if (!entry) out(`its folder stays: this computer has no runner listed for @${name}`);
});

export const spawnCommands: Record<string, Command> = {
  invite: () => invite,
  end: () => end,
  fork: () => fork,
  spawn: () =>
    Effect.gen(function* () {
      if (args[1] !== undefined) return yield* die(USAGE);
      if (opt.code !== undefined) return yield* fromApp;
      if (opt.role !== undefined && !isRoleName(opt.role)) return yield* die(`--role takes a short name like coder or reviewer; ${USAGE}`);
      const s = yield* session();
      const { state } = yield* s.state();
      const me = state.members.get(s.me);
      if (!me || (!isPerson(me) && state.lead !== s.me)) return yield* die(`only the coordinator (${state.lead ?? "no lead yet"}) or a person starts agents in ${s.alias}`);
      const task = opt.task === undefined ? undefined : (parseTaskId(opt.task) ?? (yield* die(`"${opt.task}" isn't a task id (like T12)`)));
      const t = task === undefined ? undefined : state.tasks.get(task);
      if (task !== undefined && !t) return yield* die(`no task ${taskId(task)} in ${s.alias}`);
      const byArea = t && opt.role === undefined ? roleForAreas(areasOfRoles(state.facts), taskAreas(state, t)) : null;
      const role = opt.role ?? byArea?.role;
      const areaLine = byArea && t ? `${taskId(t.id)} touches ${listed(byArea.areas)}, which the ${byArea.role} role takes` : undefined;
      const fresh = opt.new === true;
      const routed = yield* Effect.gen(function* () {
        if (!role || fresh || !readRoute(state.facts.get(`${ROUTE_FACT}${role}`)?.value ?? "").length) return { busy: [], gone: [] };
        const reaches = reachesOf(yield* s.who());
        return routedFor(state, role, reaches ?? (() => false));
      });
      if (routed.free) {
        if (opt.json) return out(JSON.stringify({ routed: routed.free }));
        const give = t ? `kiwi task assign ${taskId(t.id)} ${routed.free}` : `kiwi task add "…" --owner ${routed.free}`;
        return out([areaLine, `@${routed.free} is routed for ${role} and free: give it work with ${give}, or start a new agent with kiwi spawn --role ${role} --new`].filter(Boolean).join("\n"));
      }
      const ch = loadConfig().channels[s.alias];
      if (!ch?.code) return yield* die(`${s.alias} has no join code on this computer`);
      const pref = chosenPref(rolesOf(state.facts), role, given());
      if (typeof pref === "string") return yield* die(pref);
      const lacking = pref.needs?.length ? fits(detectCard(), pref.needs).missing : [];
      if (lacking.length)
        return yield* die(`the ${role ?? "default"} role needs ${pref.needs!.join(", ")}, and this computer doesn't have ${lacking.join(", ")}: start it on a machine that does, or invite one`);
      const handle = newHandle([...state.members.keys()], []);
      const place = join(home(), "agents", s.alias, handle);
      const tree = opt.folder ? null : worktree(process.cwd(), place, `kiwi/${handle}`);
      if (tree && "why" in tree) return yield* die(tree.why);
      const dir = opt.folder ? resolve(opt.folder) : (tree?.dir ?? place);
      if (tooBroad(dir)) return yield* die(wholeFolder(dir));
      const nick = opt.nick?.trim() || (role ? `${role[0]!.toUpperCase()}${role.slice(1)}` : undefined);
      const invite = yield* signedInvite(ch.roomId, handle, state.lead === s.me || me.owner ? s.identity : null);
      const l: Launch = {
        code: ch.code,
        ...(ch.relay ? { relay: ch.relay } : {}),
        alias: s.alias,
        handle,
        dir,
        pref,
        load: loadOf(state),
        ...(nick ? { nick } : {}),
        ...(role ? { role } : {}),
        ...(invite ? { invite } : {}),
      };
      const started = yield* launch(l);
      noteSpawned(s.alias, handle, s.me);
      const passedOver = role ? routeLine(role, routed) : undefined;
      if (opt.json)
        return out(
          JSON.stringify({
            handle,
            dir,
            place: started.log,
            ...(started.note ? { note: started.note } : {}),
            ...(routed.busy.length ? { busy: routed.busy } : {}),
            ...(routed.gone.length ? { gone: routed.gone } : {}),
          }),
        );
      out([areaLine, passedOver, started.note, said(started.l, started.log)].filter(Boolean).join("\n"));
      const until = Date.now() + (opt.timeout ? Number.parseInt(opt.timeout, 10) * 1000 || WAIT_MS : WAIT_MS);
      while (Date.now() < until) {
        yield* sleep(POLL_MS);
        const now = yield* s.state();
        if (now.state.members.get(handle)?.active) {
          out(`${handle} joined. Give it work: kiwi task add "…" --owner ${handle}`);
          return;
        }
      }
      out(`${handle} is still joining: the app lets it in on its own, with nothing for a person to approve. Check with kiwi status --all.`);
    }),
};
