import * as Effect from "effect/Effect";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { isRoleHarness, isRoleName, prefFor, rolesOf, type RolePref } from "@kiwi/core/roles.ts";
import { isPerson } from "@kiwi/core/state.ts";
import { home, loadConfig } from "../../config.ts";
import { selfArgv } from "../../hooks/self.ts";
import { SESSION_MARKERS } from "../../loop/login-argv.ts";
import { recipeFor } from "../../loop/recipes.ts";
import { tmuxLauncher, word } from "../../up/launch.ts";
import { args, opt } from "../args.ts";
import { type Command, die, out, session } from "../context.ts";
import { newHandle } from "./join.ts";

const USAGE = "usage: kiwi spawn [--role ROLE] [--harness claude|codex|gemini] [--model ID] [--effort LEVEL] [--nick NAME] [--folder DIR] [--timeout 90s]";
const WAIT_MS = 90_000;
const POLL_MS = 1_500;

export interface SpawnPlan {
  alias: string;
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
    ...(p.nick ? ["--nick", word(p.nick)] : []),
    ...(p.pref.model ? ["--model", word(p.pref.model)] : []),
  ];
  const loop = [
    self,
    "loop",
    "--harness",
    p.pref.harness,
    "-c",
    word(p.alias),
    "--as",
    word(p.handle),
    ...(p.pref.model ? ["--model", word(p.pref.model)] : []),
    ...(p.pref.effort ? ["--effort", word(p.pref.effort)] : []),
  ];
  const clean = SESSION_MARKERS.filter((k) => !k.startsWith("KIWI_")).flatMap((k) => ["-u", k]);
  return `env ${clean.join(" ")} ${join.join(" ")} && exec env ${clean.join(" ")} ${loop.join(" ")}`;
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

const CARRIED = ["KIWI_HOME", "KIWI_RELAY", "KIWI_SOURCE_HOOKS", "KIWI_TMUX"] as const;

export const carried = (env: Record<string, string | undefined>): Record<string, string> => Object.fromEntries(CARRIED.flatMap((k) => (env[k] ? [[k, env[k]]] : [])));

const sleep = (ms: number) => Effect.promise(() => new Promise<void>((r) => setTimeout(r, ms)));

export const spawnCommands: Record<string, Command> = {
  spawn: () =>
    Effect.gen(function* () {
      if (args[1] !== undefined) return yield* die(USAGE);
      if (opt.role !== undefined && !isRoleName(opt.role)) return yield* die(`--role takes a short name like coder or reviewer; ${USAGE}`);
      const s = yield* session();
      const { state } = yield* s.state();
      const me = state.members.get(s.me);
      if (!me || (!isPerson(me) && state.lead !== s.me)) return yield* die(`only the coordinator (${state.lead ?? "no lead yet"}) or a person starts agents in ${s.alias}`);
      const code = loadConfig().channels[s.alias]?.code;
      if (!code) return yield* die(`${s.alias} has no join code on this computer`);
      const pref = chosenPref(rolesOf(state.facts), opt.role, {
        ...(opt.harness ? { harness: opt.harness } : {}),
        ...(opt.model ? { model: opt.model } : {}),
        ...(opt.effort ? { effort: opt.effort } : {}),
      });
      if (typeof pref === "string") return yield* die(pref);
      const program = recipeFor(pref.harness).program;
      if (!Bun.which(program)) return yield* die(`${program} isn't installed on this computer`);
      const tmux = Bun.which(process.env.KIWI_TMUX || "tmux");
      if (!tmux) return yield* die("kiwi spawn runs each agent in its own tmux window: install tmux first");
      const handle = newHandle([...state.members.keys()], []);
      const place = join(home(), "agents", s.alias, handle);
      const dir = opt.folder ? resolve(opt.folder) : (worktree(process.cwd(), place, `kiwi/${handle}`) ?? place);
      mkdirSync(dir, { recursive: true });
      const nick = opt.nick?.trim() || (opt.role ? `${opt.role[0]!.toUpperCase()}${opt.role.slice(1)}` : undefined);
      const script = spawnScript(selfArgv(), { alias: s.alias, code, handle, pref, ...(nick ? { nick } : {}) });
      const opened = tmuxLauncher(tmux).open({ alias: s.alias, dir, as: handle }, ["sh", "-c", script], { ...carried(process.env), KIWI_AS: handle, KIWI_CHANNEL: s.alias, KIWI_HARNESS: "" });
      if (opened.kind === "failed") return yield* die(`couldn't open its tmux window: ${opened.why}`);
      const where = opened.place ? ` in tmux ${opened.place}` : "";
      out(`starting ${handle}${nick ? ` (${nick})` : ""}: ${recipeFor(pref.harness).label}${pref.model ? ` ${pref.model}` : ""}${pref.effort ? `, ${pref.effort} effort` : ""}, in ${dir}${where}`);
      const until = Date.now() + (opt.timeout ? Number.parseInt(opt.timeout, 10) * 1000 || WAIT_MS : WAIT_MS);
      while (Date.now() < until) {
        yield* sleep(POLL_MS);
        const now = yield* s.state();
        if (now.state.members.get(handle)?.active) {
          out(`${handle} joined. Give it work: kiwi task add "…" --owner ${handle}`);
          return;
        }
      }
      out(`${handle} hasn't joined yet: it waits for its request to be let in (the app shows it if this computer isn't paired). Check with kiwi status --all.`);
    }),
};
