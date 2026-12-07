import { toolSummary } from "./claude.ts";
import { bunSpawner } from "./process.ts";
import { record, rpcOver, str } from "./rpc.ts";
import type { AgentSession, SessionSpec, Spawner } from "./session.ts";
import { closeOnExit, stopProcess, Turns } from "./turns.ts";

export const geminiAcpArgv = (spec: SessionSpec): string[] => [spec.bin, "--acp", ...(spec.model ? ["-m", spec.model] : [])];

export function permissionAnswer(params: Record<string, unknown>, allow: boolean): Record<string, unknown> {
  const options = Array.isArray(params.options) ? params.options.map(record) : [];
  const wanted = allow ? ["allow_always", "allow_once"] : ["reject_once", "reject_always"];
  for (const kind of wanted) {
    const hit = options.find((o) => o.kind === kind && str(o.optionId));
    if (hit) return { outcome: { outcome: "selected", optionId: hit.optionId } };
  }
  return { outcome: { outcome: "cancelled" } };
}

export function startGemini(spec: SessionSpec, spawn: Spawner = bunSpawner): AgentSession {
  const proc = spawn(geminiAcpArgv(spec), spec.cwd, { ...process.env, ...spec.env });
  let sessionId = spec.resume;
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
        if (method !== "session/update") return;
        const update = record(params.update);
        const kind = str(update.sessionUpdate);
        if (kind === "agent_message_chunk") said += str(record(update.content).text) ?? "";
        else if (kind === "tool_call") {
          flush();
          const title = str(update.title) ?? "tool";
          turns.events.push({ type: "tool", id: str(update.toolCallId) ?? "", name: str(update.kind) ?? "tool", summary: toolSummary(title, undefined) });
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
      await rpc.request("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
      if (sessionId) await rpc.request("session/load", { sessionId, cwd: spec.cwd, mcpServers: [] });
      else sessionId = str(record(await rpc.request("session/new", { cwd: spec.cwd, mcpServers: [] })).sessionId);
      if (!sessionId) throw new Error("gemini --acp started no session");
      turns.events.push({ type: "started", sessionId, ...(spec.model ? { model: spec.model } : {}) });
      turns.start();
    } catch (err) {
      turns.events.push({ type: "turn-end", ok: false, error: err instanceof Error ? err.message : String(err) });
      proc.kill("SIGTERM");
    }
  })();
  turns.send(spec.brief);
  closeOnExit(proc, turns.events, rpc.done);
  return {
    provider: "gemini",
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
