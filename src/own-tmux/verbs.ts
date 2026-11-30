import { statSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { Config } from "../config.ts";
import { agentArgv, closeAgent, harnessBin, startable, isPane, listAgents, openWindow, restartAgent, restartArgv, seatIn, stopAgent, windowName, type OwnAgent, type Placed } from "./agents.ts";
import type { OwnTmux } from "./server.ts";
import { claudeBinVersion } from "../loop/claude.ts";
import { recipeFor } from "../loop/recipes.ts";
import { SEAT_TOKEN, UP_LOOP } from "../hold.ts";

const AGENT_VERBS = ["agent-seat", "agent-new", "agent-stop", "agent-restart", "agent-close", "agents"] as const;

export type AgentVerb = (typeof AGENT_VERBS)[number];

export const isAgentVerb = (v: string): v is AgentVerb => AGENT_VERBS.some((a) => a === v);

export interface AgentDeps {
  own: OwnTmux | null;
  home: string;
  config: () => Config;
  kiwi: () => string[];
  stop?: (pid: number) => Promise<void>;
  start?: (harness: string, line: string) => Promise<string[]>;
}

export type AgentAnswer = { placed: Placed } | { agents: OwnAgent[] } | Record<string, never>;

async function defaultStart(harness: string, line: string): Promise<string[]> {
  const startup = startable(harness);
  const bin = await harnessBin(startup);
  const version = startup === "claude" ? await claudeBinVersion(bin) : null;
  try {
    recipeFor(startup).hooks(version);
  } catch {
    // A settings file Kiwi can't read or write is the person's: the agent still starts, and kiwi status shows its hooks as missing.
  }
  return agentArgv(harness, line, bin);
}

const SEAT_ENV = new Set([SEAT_TOKEN, UP_LOOP]);

export function seatCommand(argv: readonly string[], kiwi: readonly string[]): boolean {
  if (argv.length <= kiwi.length || kiwi.some((w, i) => argv[i] !== w)) return false;
  const [verb, flag] = argv.slice(kiwi.length);
  return (verb === "up" && flag === "--seat") || (verb === "loop" && flag === "--harness");
}

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

function folder(v: unknown): string {
  const dir = str(v);
  if (!dir || !isAbsolute(dir)) throw new Error('agent-new needs {"dir"}: an absolute path to a folder');
  let isDir: boolean;
  try {
    isDir = statSync(dir).isDirectory();
  } catch {
    // A missing folder is the caller's mistake, said below.
    isDir = false;
  }
  if (!isDir) throw new Error(`${dir} isn't a folder on this computer`);
  return dir;
}

function paneOf(verb: string, params: Record<string, unknown>): string {
  const pane = params["pane"];
  if (!isPane(pane)) throw new Error(`${verb} needs {"pane"}: a pane id like %3`);
  return pane;
}

function server(d: AgentDeps): OwnTmux {
  if (!d.own) throw new Error("this computer has no tmux Kiwi can run agents in");
  return d.own;
}

export async function agentVerb(verb: AgentVerb, params: Record<string, unknown>, d: AgentDeps): Promise<AgentAnswer> {
  switch (verb) {
    case "agents": {
      const own = d.own;
      if (!own || !(await own.alive())) return { agents: [] };
      return { agents: await listAgents(own, d.config()) };
    }
    case "agent-new": {
      const own = server(d);
      const harness = str(params["harness"]);
      const line = str(params["line"]);
      if (!harness || !line) throw new Error('agent-new needs {"harness", "dir", "line"}');
      const dir = folder(params["dir"]);
      const argv = await (d.start ?? defaultStart)(harness, line);
      await own.ensure();
      return { placed: await openWindow(own, { dir, name: windowName(str(params["name"]), harness) }, argv, { KIWI_HOME: d.home }) };
    }
    case "agent-seat": {
      const own = server(d);
      const argv = params["argv"];
      const env = params["env"] ?? {};
      if (!Array.isArray(argv) || !argv.every((a) => typeof a === "string")) throw new Error('agent-seat needs {"dir", "name", "argv"}');
      if (!seatCommand(argv, d.kiwi())) throw new Error("agent-seat starts only kiwi up --seat or kiwi loop");
      if (typeof env !== "object" || env === null || Object.entries(env).some(([k, v]) => !SEAT_ENV.has(k) || typeof v !== "string"))
        throw new Error(`agent-seat takes only ${[...SEAT_ENV].join(" and ")} in env`);
      const dir = folder(params["dir"]);
      await own.ensure();
      return { placed: await openWindow(own, { dir, name: windowName(str(params["name"]), "kiwi") }, argv, { ...(env as Record<string, string>), KIWI_HOME: d.home }) };
    }
    case "agent-stop":
      await stopAgent(server(d), paneOf(verb, params), d.stop);
      return {};
    case "agent-close":
      await closeAgent(server(d), paneOf(verb, params), d.stop);
      return {};
    case "agent-restart": {
      const own = server(d);
      const pane = paneOf(verb, params);
      const seat = seatIn(d.config(), own.socket, pane);
      const listed = (await listAgents(own, d.config())).find((a) => a.pane === pane);
      if (!listed) throw new Error(`no agent in pane ${pane} of Kiwi's tmux`);
      await restartAgent(own, pane, seat?.dir ?? listed.dir, restartArgv(d.kiwi(), seat), d.stop, { KIWI_HOME: d.home });
      return {};
    }
  }
}
