import { toolSummary } from "./claude.ts";
import { bunSpawner } from "./process.ts";
import { record, rpcOver, str } from "./rpc.ts";
import type { AgentSession, SessionSpec, Spawner } from "./session.ts";
import { closeOnExit, stopProcess, Turns } from "./turns.ts";

const APPROVALS = new Set(["item/commandExecution/requestApproval", "item/fileChange/requestApproval"]);

export const codexArgv = (spec: SessionSpec): string[] => [spec.bin, "app-server"];

export function codexThreadParams(spec: SessionSpec): Record<string, unknown> {
  const full = spec.permission === "bypass";
  return {
    cwd: spec.cwd,
    ...(spec.model ? { model: spec.model } : {}),
    approvalPolicy: "never",
    sandbox: full ? "danger-full-access" : spec.permission === "plan" ? "read-only" : "workspace-write",
  };
}

export function codexItemEvent(item: Record<string, unknown>) {
  const kind = str(item.type);
  if (kind === "agentMessage" && str(item.text)) return { type: "text" as const, text: item.text as string };
  if (kind === "commandExecution") return { type: "tool" as const, id: str(item.id) ?? "", name: "Bash", summary: toolSummary("Bash", { command: str(item.command) }) };
  if (kind === "fileChange") {
    const changes = Array.isArray(item.changes) ? item.changes.map((c) => str(record(c).path)).filter(Boolean) : [];
    return { type: "tool" as const, id: str(item.id) ?? "", name: "Edit", summary: toolSummary("Edit", { file_path: changes.join(", ") }) };
  }
  if (kind === "mcpToolCall") return { type: "tool" as const, id: str(item.id) ?? "", name: str(item.tool) ?? "mcp", summary: str(item.tool) ?? "mcp" };
  return null;
}

export function startCodex(spec: SessionSpec, spawn: Spawner = bunSpawner): AgentSession {
  const proc = spawn(codexArgv(spec), spec.cwd, { ...process.env, ...spec.env });
  let threadId = spec.resume;
  let turnId: string | undefined;
  const turns: Turns = new Turns(async (text) => {
    const r = record(await rpc.request("turn/start", { threadId, input: [{ type: "text", text, textElements: [] }] }));
    turnId = str(record(r.turn).id) ?? turnId;
  });
  const rpc = rpcOver(proc, {
    notification: (method, params) => {
      if (method === "item/completed") {
        const event = codexItemEvent(record(params.item));
        if (event) turns.events.push(event);
      } else if (method === "item/started") {
        const item = record(params.item);
        if (str(item.type) === "commandExecution" || str(item.type) === "fileChange") return;
      } else if (method === "turn/started") turnId = str(record(params.turn).id) ?? turnId;
      else if (method === "turn/completed") {
        const turn = record(params.turn);
        const status = str(turn.status);
        const error = str(record(turn.error).message);
        turns.ended({ type: "turn-end", ok: status === "completed", ...(status !== "completed" ? { error: error ?? status ?? "the turn failed" } : {}) });
      }
    },
    request: async (method) => {
      if (APPROVALS.has(method)) return { decision: spec.permission === "bypass" ? "acceptForSession" : "decline" };
      return {};
    },
  });
  void (async () => {
    try {
      await rpc.request("initialize", { clientInfo: { name: "kiwi", title: "Kiwi Channels", version: "1" }, capabilities: { experimentalApi: true } });
      rpc.notify("initialized");
      const r = record(threadId ? await rpc.request("thread/resume", { threadId, ...codexThreadParams(spec) }) : await rpc.request("thread/start", codexThreadParams(spec)));
      threadId = str(record(r.thread).id) ?? threadId;
      if (!threadId) throw new Error("codex app-server started no thread");
      turns.events.push({ type: "started", sessionId: threadId, ...(spec.model ? { model: spec.model } : {}) });
      turns.start();
    } catch (err) {
      turns.events.push({ type: "turn-end", ok: false, error: err instanceof Error ? err.message : String(err) });
      proc.kill("SIGTERM");
    }
  })();
  turns.send(spec.brief);
  closeOnExit(proc, turns.events, rpc.done);
  return {
    provider: "codex",
    capabilities: { queue: true, interrupt: true, resume: true },
    events: turns.events,
    send: (text) => turns.send(text),
    interrupt: async () => {
      if (threadId && turnId) await rpc.request("turn/interrupt", { threadId, turnId });
    },
    stop: () => stopProcess(proc),
    sessionId: () => threadId,
  };
}
