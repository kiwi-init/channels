import { resolve } from "node:path";
import * as Effect from "effect/Effect";
import { mintInvite } from "@kiwi/core/invite.ts";
import { inviteLine } from "@kiwi/core/join-line.ts";
import { loadConfig } from "../../config.ts";
import { certifiedMachine } from "../../machine.ts";
import type { OwnAgent } from "../../own-tmux/agents.ts";
import { args, opt } from "../args.ts";
import { type Command, die, out, Quit } from "../context.ts";

const NEW_USAGE = "usage: kiwi new [--harness claude|codex|grok|mimo] [--folder DIR] -c CHANNEL [--nick NAME] [--persona TOKEN]";
const AGENTS_USAGE = "usage: kiwi agents [--json] · kiwi agents stop|restart|close NAME (a handle, its window's name, or a pane like %3)";

type Verb = "agent-new" | "agent-stop" | "agent-restart" | "agent-close" | "agents";

const daemon = (verb: Verb, params: Record<string, unknown> = {}) =>
  Effect.gen(function* () {
    const { daemonAgent, ensureDaemon } = yield* Effect.promise(() => import("../../daemon.ts"));
    yield* Effect.promise(() => ensureDaemon());
    const what = verb === "agents" ? "list its agents" : `${verb.replace("agent-", "")} the agent`;
    return yield* Effect.tryPromise({
      try: () => daemonAgent(verb, params),
      catch: (err) => new Quit({ message: `kiwi's daemon didn't ${what}: ${err instanceof Error ? err.message : String(err)}`, code: 1 }),
    });
  });

function channelFor(given: string | undefined): string | { error: string } {
  const aliases = Object.keys(loadConfig().channels);
  if (given) return aliases.includes(given) ? given : { error: `unknown channel "${given}" (see: kiwi channels)` };
  if (aliases.length === 1 && aliases[0]) return aliases[0];
  return { error: `${aliases.length ? "this computer is in several channels" : "this computer is in no channel yet"}: pass -c CHANNEL. ${NEW_USAGE}` };
}

export function pickAgent(agents: readonly OwnAgent[], name: string, alias?: string): OwnAgent | string {
  const inChannel = (a: OwnAgent) => !alias || a.seat?.alias === alias;
  const found = agents.filter((a) => inChannel(a) && (a.pane === name || a.seat?.as === name || a.name === name));
  if (found.length === 1 && found[0]) return found[0];
  if (!found.length) return `no agent named ${name} in Kiwi's tmux (see: kiwi agents)`;
  return `${found.length} agents answer to ${name}: name one by its pane (${found.map((a) => a.pane).join(", ")}) or pass -c CHANNEL`;
}

function agentLine(a: OwnAgent): string {
  const who = a.seat ? `${a.seat.as} in ${a.seat.alias}${a.seat.harness ? ` (${a.seat.harness})` : ""}` : `${a.name}, not joined yet`;
  return `${a.pane.padEnd(5)} ${a.dead ? "stopped" : "running"}  ${who}  ${a.dir}`;
}

export const newCommands: Record<string, Command> = {
  new: () =>
    Effect.gen(function* () {
      if (args[1] !== undefined) return yield* die(NEW_USAGE);
      const alias = channelFor(opt.channel);
      if (typeof alias !== "string") return yield* die(alias.error);
      const channel = loadConfig().channels[alias];
      if (!channel?.code) return yield* die(`this computer has no join code for ${alias}: join it again from your own terminal`);
      const harness = opt.harness ?? "claude";
      const dir = resolve(opt.folder ?? process.cwd());
      const machine = yield* Effect.try({
        try: () => certifiedMachine(),
        catch: (err) => new Quit({ message: `kiwi new couldn't read this computer's key: ${err instanceof Error ? err.message : String(err)}`, code: 1 }),
      });
      const nick = opt.nick ? { nick: opt.nick } : {};
      const invite = machine ? yield* Effect.promise(() => mintInvite(machine, channel.roomId, nick)) : null;
      const line = inviteLine(channel.relay, channel.code, { ...nick, persona: opt.persona ?? null, invite });
      const r = yield* daemon("agent-new", { harness, dir, line, ...(opt.nick ? { name: opt.nick } : {}) });
      const placed = r["placed"] as { pane: string } | undefined;
      if (opt.json) return out(JSON.stringify({ pane: placed?.pane ?? null, channel: alias, harness, dir }));
      out(
        `started ${harness} in ${dir}, pane ${placed?.pane ?? "?"} of Kiwi's tmux: it asks to join ${alias}: let in at once on a computer you added while your app runs, else once you check its 6 digits`,
      );
    }),
  agents: () =>
    Effect.gen(function* () {
      const action = args[1];
      const listed = ((yield* daemon("agents"))["agents"] ?? []) as OwnAgent[];
      if (action === undefined) {
        if (opt.json) return out(JSON.stringify(listed));
        if (!listed.length) return out("no agents in Kiwi's tmux (start one: kiwi new -c CHANNEL)");
        for (const a of listed) out(agentLine(a));
        return;
      }
      const verb = action === "stop" ? "agent-stop" : action === "restart" ? "agent-restart" : action === "close" ? "agent-close" : null;
      const name = args[2];
      if (!verb || !name || args[3] !== undefined) return yield* die(AGENTS_USAGE);
      const agent = pickAgent(listed, name, opt.channel);
      if (typeof agent === "string") return yield* die(agent);
      yield* daemon(verb, { pane: agent.pane });
      out(`${action === "stop" ? "stopped" : action === "restart" ? "restarted" : "closed"} ${agent.seat?.as ?? agent.name} (${agent.pane})`);
    }),
};
