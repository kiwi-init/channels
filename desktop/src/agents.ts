import { NEW_AGENT_HARNESSES } from "@kiwi/core/new-agent.ts";
import { inviteLine } from "@kiwi/core/join-line.ts";

import type { AgentDone, NewAgentRequest, OwnAgentView } from "./bridge.ts";
import { daemonAgents, daemonAgentVerb, kiwiHome } from "./daemon-client.ts";

const PANE = /^%\d{1,10}$/;
const CODE = /^[A-Za-z0-9_.~=-]{1,512}$/;
const TOKEN = /^[A-Za-z0-9_.~=-]{1,4096}$/;
const NICK = /^[A-Za-z0-9._-]{1,32}$/;
const ACTIVITY = new Set(["working", "waiting", "idle"]);

const said = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export function newAgentRequestOf(v: unknown): NewAgentRequest | null {
  if (!v || typeof v !== "object") return null;
  const x = v as Record<string, unknown>;
  const { code, harness, folder, nick, persona, invite } = x;
  if (typeof code !== "string" || !CODE.test(code)) return null;
  if (typeof harness !== "string" || !(NEW_AGENT_HARNESSES as readonly string[]).includes(harness)) return null;
  if (typeof folder !== "string" || !folder.startsWith("/") || folder.length > 4096) return null;
  if (typeof nick !== "string" || !NICK.test(nick)) return null;
  if (persona !== undefined && (typeof persona !== "string" || !TOKEN.test(persona))) return null;
  if (invite !== undefined && (typeof invite !== "string" || !TOKEN.test(invite))) return null;
  return { code, harness, folder, nick, ...(persona ? { persona } : {}), ...(invite ? { invite } : {}) };
}

export function ownAgentOf(v: unknown): OwnAgentView | null {
  if (!v || typeof v !== "object") return null;
  const x = v as Record<string, unknown>;
  const { pane, name, dir, dead, activity, seat } = x;
  if (typeof pane !== "string" || !PANE.test(pane) || typeof name !== "string" || typeof dir !== "string" || typeof dead !== "boolean") return null;
  const s = seat && typeof seat === "object" ? (seat as Record<string, unknown>) : null;
  return {
    pane,
    name,
    dir,
    dead,
    activity: typeof activity === "string" && ACTIVITY.has(activity) ? (activity as OwnAgentView["activity"]) : null,
    seat: s && typeof s["as"] === "string" ? { code: typeof s["code"] === "string" ? s["code"] : null, as: s["as"] } : null,
  };
}

export async function agentNew(v: unknown, relay: string, home: string = kiwiHome()): Promise<AgentDone> {
  const req = newAgentRequestOf(v);
  if (!req) return { ok: false, detail: "the app asked for an agent it can't check" };
  try {
    const line = inviteLine(relay, req.code, { nick: req.nick, persona: req.persona ?? null, invite: req.invite ?? null });
    const r = await daemonAgentVerb("agent-new", { harness: req.harness, dir: req.folder, line, name: req.nick }, home);
    const placed = r["placed"] as { pane?: unknown } | undefined;
    return typeof placed?.pane === "string" && PANE.test(placed.pane) ? { ok: true, pane: placed.pane } : { ok: false, detail: "the daemon opened no pane" };
  } catch (err) {
    return { ok: false, detail: said(err) };
  }
}

export async function ownAgents(home: string = kiwiHome()): Promise<OwnAgentView[]> {
  return (await daemonAgents(home)).map(ownAgentOf).filter((a): a is OwnAgentView => a !== null);
}

export async function agentControl(verb: "agent-stop" | "agent-restart", pane: unknown, home: string = kiwiHome()): Promise<AgentDone> {
  if (typeof pane !== "string" || !PANE.test(pane)) return { ok: false, detail: "that isn't a pane of Channels' own tmux" };
  try {
    await daemonAgentVerb(verb, { pane }, home);
    return { ok: true, pane };
  } catch (err) {
    return { ok: false, detail: said(err) };
  }
}
