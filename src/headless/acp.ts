import type { SpawnHarness } from "@kiwi/core/spawn-harnesses.ts";
import { toolSummary } from "./claude.ts";
import { bunSpawner } from "./process.ts";
import { record, rpcOver, str, type RpcPeer } from "./rpc.ts";
import type { AgentSession, SessionSpec, Spawner } from "./session.ts";
import { closeOnExit, stopProcess, Turns } from "./turns.ts";

type Json = Record<string, unknown>;

export type AcpHarness = Extract<SpawnHarness, "agy" | "opencode">;

export const acpArgv = (spec: SessionSpec): string[] => [spec.bin, "acp"];

export function permissionAnswer(params: Json, allow: boolean): Json {
  const options = Array.isArray(params.options) ? params.options.map(record) : [];
  const wanted = allow ? ["allow_always", "allow_once"] : ["reject_once", "reject_always"];
  for (const kind of wanted) {
    const hit = options.find((o) => o.kind === kind && str(o.optionId));
    if (hit) return { outcome: { outcome: "selected", optionId: hit.optionId } };
  }
  return { outcome: { outcome: "cancelled" } };
}

interface Choice {
  id: string;
  values: string[];
}

function choiceOf(opened: Json, category: string): Choice | null {
  const options = Array.isArray(opened.configOptions) ? opened.configOptions.map(record) : [];
  const hit = options.find((o) => o.category === category && str(o.id));
  if (!hit) return null;
  const values = (Array.isArray(hit.options) ? hit.options.map(record) : []).flatMap((o) => (str(o.value) ? [o.value as string] : []));
  return { id: hit.id as string, values };
}

export interface Setting {
  method: string;
  params: Json;
}

export function settingsFor(opened: Json, sessionId: string, want: { model?: string; effort?: string }): { set: Setting[]; skipped: string[] } {
  const set: Setting[] = [];
  const skipped: string[] = [];
  const pick = (what: "model" | "effort", category: string, value: string | undefined) => {
    if (!value) return;
    const choice = choiceOf(opened, category);
    if (choice && choice.values.includes(value)) set.push({ method: "session/set_config_option", params: { sessionId, configId: choice.id, value } });
    else if (choice) skipped.push(`${what} ${value} isn't one it offers (${choice.values.join(", ")})`);
    else skipped.push(`it takes no ${what}`);
  };
  pick("model", "model", want.model);
  pick("effort", "thought_level", want.effort);
  return { set, skipped };
}

async function open(rpc: RpcPeer, spec: SessionSpec, caps: Json): Promise<{ sessionId: string; opened: Json; note?: string }> {
  const base = { cwd: spec.cwd, mcpServers: [] };
  let note: string | undefined;
  const how = !spec.resume ? null : record(caps.sessionCapabilities).resume ? "session/resume" : caps.loadSession ? "session/load" : null;
  if (spec.resume && how) {
    try {
      return { sessionId: spec.resume, opened: record(await rpc.request(how, { sessionId: spec.resume, ...base })) };
    } catch (err) {
      // A session the harness no longer has: start a fresh one and say why in the log.
      note = `couldn't resume ${spec.resume} (${err instanceof Error ? err.message : String(err)}): started a fresh session`;
    }
  }
  const opened = record(await rpc.request("session/new", base));
  const sessionId = str(opened.sessionId);
  if (!sessionId) throw new Error("session/new started no session");
  return { sessionId, opened, ...(note ? { note } : {}) };
}

export function startAcp(provider: AcpHarness, spec: SessionSpec, spawn: Spawner = bunSpawner): AgentSession {
  const proc = spawn(acpArgv(spec), spec.cwd, { ...process.env, ...spec.env });
  let sessionId: string | undefined;
  let replaying = !!spec.resume;
  let said = "";
  const flush = () => {
    if (said.trim()) turns.events.push({ type: "text", text: said });
    said = "";
  };
  const turns: Turns = new Turns(async (text) => {
    const r = record(await rpc.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] }));
    flush();
    const stop = str(r.stopReason) ?? "end_turn";
    turns.ended({ type: "turn-end", ok: stop === "end_turn", ...(stop !== "end_turn" ? { error: stop } : {}) });
  });
  const rpc = rpcOver(
    proc,
    {
      notification: (method, params) => {
        if (method !== "session/update" || replaying || (sessionId && str(params.sessionId) && params.sessionId !== sessionId)) return;
        const update = record(params.update);
        const kind = str(update.sessionUpdate);
        if (kind === "agent_message_chunk") said += str(record(update.content).text) ?? "";
        else if (kind === "tool_call") {
          flush();
          const title = str(update.title) ?? "tool";
          turns.events.push({ type: "tool", id: str(update.toolCallId) ?? "", name: str(update.kind) ?? "tool", summary: toolSummary(title, update.rawInput) });
        }
      },
      request: async (method, params) => {
        if (method === "session/request_permission") return permissionAnswer(params, spec.permission === "bypass");
        throw new Error(`kiwi doesn't serve ${method}`);
      },
    },
    { jsonrpc: true },
  );
  void (async () => {
    try {
      const caps = record(
        record(await rpc.request("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } })).agentCapabilities,
      );
      const s = await open(rpc, spec, caps);
      sessionId = s.sessionId;
      replaying = false;
      const { set, skipped } = settingsFor(s.opened, s.sessionId, { ...(spec.model ? { model: spec.model } : {}), ...(spec.effort ? { effort: spec.effort } : {}) });
      for (const one of set) await rpc.request(one.method, one.params);
      turns.events.push({ type: "started", sessionId: s.sessionId, ...(spec.model && !skipped.some((w) => w.startsWith("model")) ? { model: spec.model } : {}) });
      for (const note of [s.note, ...skipped.map((w) => `${provider}: ${w}, so it keeps its own`)]) if (note) turns.events.push({ type: "text", text: note });
      turns.start();
    } catch (err) {
      turns.events.push({ type: "turn-end", ok: false, error: err instanceof Error ? err.message : String(err) });
      proc.kill("SIGTERM");
    }
  })();
  turns.send(spec.brief);
  closeOnExit(proc, turns.events, rpc.done);
  return {
    provider,
    capabilities: { queue: true, interrupt: true, resume: true },
    events: turns.events,
    send: (text) => turns.send(text),
    interrupt: async () => {
      if (sessionId) rpc.notify("session/cancel", { sessionId });
    },
    stop: () => stopProcess(proc),
    sessionId: () => sessionId,
  };
}
