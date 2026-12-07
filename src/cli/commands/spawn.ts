import * as Effect from "effect/Effect";
import { spawn as spawnChild } from "node:child_process";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { isRoleHarness, isRoleName, prefFor, rolesOf, type RolePref } from "@kiwi/core/roles.ts";
import { isPerson } from "@kiwi/core/state.ts";
import { home, loadConfig } from "../../config.ts";
import { loginPath } from "../../login-shell.ts";
import { loadMachine } from "../../machine.ts";
import type { Identity } from "@kiwi/core/identity.ts";
import { mintInvite } from "@kiwi/core/invite.ts";
import { decodeJoinCode } from "@kiwi/core/crypto.ts";
import { SEAT_TOKEN } from "../../hold.ts";
import { selfArgv } from "../../hooks/self.ts";
import { SESSION_MARKERS } from "../../loop/login-argv.ts";
import { recipeFor } from "../../loop/recipes.ts";
import { word } from "../../up/launch.ts";
import { args, opt } from "../args.ts";
import { type Command, die, NAME_RE, out, session } from "../context.ts";
import { newHandle } from "./join.ts";

const USAGE =
  "usage: kiwi spawn [--role ROLE] [--harness claude|codex|gemini] [--model ID] [--effort LEVEL] [--nick NAME] [--folder DIR] [--timeout 90s] [--json] · from the app: kiwi spawn --code CODE --as HANDLE --folder DIR [--invite TOKEN] [--harness H] [--model ID] [--nick NAME] [--json]";
const WAIT_MS = 90_000;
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

export function spawnScript(kiwi: readonly string[], p: SpawnPlan): string {
  const self = kiwi.map(word).join(" ");
  const join = [
    self,
    "join",
    word(p.code),
    "--as",
    word(p.handle),
    "--harness",
    p.pref.harness,
    "--timeout",
    "10m",
    ...(p.invite ? ["--invite", word(p.invite)] : []),
    ...(p.relay ? ["--relay", word(p.relay)] : []),
    ...(p.nick ? ["--nick", word(p.nick)] : []),
    "--model",
    word(p.pref.model ?? "default"),
  ];
  const run = [
    self,
    "run",
    "--harness",
    p.pref.harness,
    ...(p.alias ? ["-c", word(p.alias)] : []),
    "--as",
    word(p.handle),
    ...(p.pref.model ? ["--model", word(p.pref.model)] : []),
    ...(p.pref.effort ? ["--effort", word(p.pref.effort)] : []),
  ];
  const clean = SESSION_MARKERS.filter((k) => !k.startsWith("KIWI_")).flatMap((k) => ["-u", k]);
  return `env ${clean.join(" ")} ${join.join(" ")} && exec env ${clean.join(" ")} ${run.join(" ")}`;
}

export function chosenPref(roles: ReturnType<typeof rolesOf>, role: string | undefined, given: { harness?: string; model?: string; effort?: string }): RolePref | string {
  if (given.harness !== undefined && !isRoleHarness(given.harness)) return `--harness takes claude, codex or gemini, not ${given.harness}`;
  const base = given.harness ? { harness: given.harness } : (prefFor(roles, role) ?? { harness: "claude" as const });
  const pref: RolePref = {
    harness: base.harness,
    ...((given.model ?? (given.harness ? undefined : base.model)) ? { model: given.model ?? base.model } : {}),
    ...((given.effort ?? (given.harness ? undefined : base.effort)) ? { effort: given.effort ?? base.effort } : {}),
  };
  const recipe = recipeFor(pref.harness);
  if (pref.effort && !recipe.takesEffort) return `${recipe.label} keeps its effort in its own settings: drop --effort, or set the role without one`;
  if (pref.model && !recipe.takesModel) return `${recipe.label} takes its model from its own settings: drop --model`;
  return pref;
}

function worktree(from: string, dir: string, branch: string): string | null {
  const top = Bun.spawnSync(["git", "-C", from, "rev-parse", "--show-toplevel"], { stdout: "pipe", stderr: "pipe" });
  if (top.exitCode !== 0) return null;
  const add = Bun.spawnSync(["git", "-C", top.stdout.toString().trim(), "worktree", "add", "-b", branch, dir], { stdout: "pipe", stderr: "pipe" });
  return add.exitCode === 0 ? dir : null;
}

const CARRIED = ["KIWI_HOME", "KIWI_RELAY", "KIWI_SOURCE_HOOKS"] as const;

export const carried = (env: Record<string, string | undefined>): Record<string, string> => Object.fromEntries(CARRIED.flatMap((k) => (env[k] ? [[k, env[k]]] : [])));

const sleep = (ms: number) => Effect.promise(() => new Promise<void>((r) => setTimeout(r, ms)));

const found = (program: string) => Effect.promise(async () => Bun.which(program, { PATH: process.env.PATH ?? "" }) ?? Bun.which(program, { PATH: await loginPath() }));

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
  invite?: string;
  pref: RolePref;
}

export const agentLog = (handle: string): string => join(home(), "agents", "logs", `${handle}.log`);

function detach(script: string, dir: string, log: string, env: Record<string, string | undefined>): number | null {
  mkdirSync(join(log, ".."), { recursive: true });
  const fd = openSync(log, "a");
  try {
    const child = spawnChild("/bin/sh", ["-c", script], { cwd: dir, detached: true, stdio: ["ignore", fd, fd], env });
    child.unref();
    return child.pid ?? null;
  } finally {
    closeSync(fd);
  }
}

const launch = (l: Launch) =>
  Effect.gen(function* () {
    if (!(yield* found(recipeFor(l.pref.harness).program))) return yield* die(`${recipeFor(l.pref.harness).program} isn't installed on this computer`);
    mkdirSync(l.dir, { recursive: true });
    const script = spawnScript(selfArgv(), {
      ...(l.alias ? { alias: l.alias } : {}),
      code: l.code,
      handle: l.handle,
      pref: l.pref,
      ...(l.nick ? { nick: l.nick } : {}),
      ...(l.invite ? { invite: l.invite } : {}),
      ...(l.relay ? { relay: l.relay } : {}),
    });
    const log = agentLog(l.handle);
    const inherited = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== SEAT_TOKEN && k !== "KIWI_CHANNEL" && k !== "KIWI_AS"));
    const pid = detach(script, l.dir, log, {
      ...inherited,
      ...carried(process.env),
      PATH: [process.env.PATH, yield* Effect.promise(() => loginPath())].filter(Boolean).join(":"),
      KIWI_AS: l.handle,
      ...(l.alias ? { KIWI_CHANNEL: l.alias } : {}),
      KIWI_HARNESS: "",
    });
    if (pid === null) return yield* die(`couldn't start ${l.handle}: see ${log}`);
    return log;
  });

const said = (l: Launch, place: string | null): string =>
  `starting ${l.handle}${l.nick ? ` (${l.nick})` : ""}: ${recipeFor(l.pref.harness).label}${l.pref.model ? ` ${l.pref.model}` : ""}${l.pref.effort ? `, ${l.pref.effort} effort` : ""}, in ${l.dir}${place ? `; its log is ${place}` : ""}`;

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
  const l: Launch = {
    code,
    handle: opt.as,
    dir: resolve(opt.folder.replace(/^~(?=$|\/)/, homedir())),
    pref,
    ...(opt.nick?.trim() ? { nick: opt.nick.trim() } : {}),
    ...(opt.invite ? { invite: opt.invite } : {}),
    ...(opt.relay ? { relay: opt.relay } : {}),
  };
  const place = yield* launch(l);
  out(opt.json ? JSON.stringify({ handle: l.handle, dir: l.dir, place }) : said(l, place));
});

export const spawnCommands: Record<string, Command> = {
  spawn: () =>
    Effect.gen(function* () {
      if (args[1] !== undefined) return yield* die(USAGE);
      if (opt.code !== undefined) return yield* fromApp;
      if (opt.role !== undefined && !isRoleName(opt.role)) return yield* die(`--role takes a short name like coder or reviewer; ${USAGE}`);
      const s = yield* session();
      const { state } = yield* s.state();
      const me = state.members.get(s.me);
      if (!me || (!isPerson(me) && state.lead !== s.me)) return yield* die(`only the coordinator (${state.lead ?? "no lead yet"}) or a person starts agents in ${s.alias}`);
      const ch = loadConfig().channels[s.alias];
      if (!ch?.code) return yield* die(`${s.alias} has no join code on this computer`);
      const pref = chosenPref(rolesOf(state.facts), opt.role, given());
      if (typeof pref === "string") return yield* die(pref);
      const handle = newHandle([...state.members.keys()], []);
      const place = join(home(), "agents", s.alias, handle);
      const dir = opt.folder ? resolve(opt.folder) : (worktree(process.cwd(), place, `kiwi/${handle}`) ?? place);
      const nick = opt.nick?.trim() || (opt.role ? `${opt.role[0]!.toUpperCase()}${opt.role.slice(1)}` : undefined);
      const invite = yield* signedInvite(ch.roomId, handle, state.lead === s.me || me.owner ? s.identity : null);
      const l: Launch = { code: ch.code, ...(ch.relay ? { relay: ch.relay } : {}), alias: s.alias, handle, dir, pref, ...(nick ? { nick } : {}), ...(invite ? { invite } : {}) };
      const where = yield* launch(l);
      if (opt.json) return out(JSON.stringify({ handle, dir, place: where }));
      out(said(l, where));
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
