import { toolSummary } from "./claude.ts";
import { bunSpawner } from "./process.ts";
import { record, str } from "./rpc.ts";
import type { AgentSession, SessionSpec, Spawner } from "./session.ts";
import { closeOnExit, stopProcess, Turns } from "./turns.ts";

type Json = Record<string, unknown>;

const ASKS = new Set(["select", "confirm", "input", "editor"]);

export const piArgv = (spec: SessionSpec): string[] => [
  spec.bin,
  "--mode",
  "rpc",
  ...(spec.resume ? ["--session", spec.resume] : []),
  ...(spec.model ? ["--model", spec.model] : []),
  ...(spec.effort ? ["--thinking", spec.effort] : []),
];

export function piAnswer(request: Json, allow: boolean): Json | null {
  const method = str(request.method);
  if (!method || !ASKS.has(method)) return null;
  return method === "confirm" ? { type: "extension_ui_response", id: request.id, confirmed: allow } : { type: "extension_ui_response", id: request.id, cancelled: true };
}

export function startPi(spec: SessionSpec, spawn: Spawner = bunSpawner): AgentSession {
  const proc = spawn(piArgv(spec), spec.cwd, { ...process.env, ...spec.env });
  let sessionId: string | undefined;
  let said = "";
  let failed: string | undefined;
  let next = 0;
  const waiting = new Map<string, { resolve: (r: Json) => void; reject: (e: Error) => void }>();
  const flush = () => {
    if (said.trim()) turns.events.push({ type: "text", text: said });
    said = "";
  };
  const ask = (command: Json): Promise<Json> =>
    new Promise((resolve, reject) => {
      const id = `k${++next}`;
      waiting.set(id, { resolve, reject });
      proc.write(JSON.stringify({ ...command, id }));
    });
  const settle = (aborted: boolean) => {
    flush();
    const error = aborted ? "aborted" : failed;
    failed = undefined;
    turns.ended({ type: "turn-end", ok: !error, ...(error ? { error } : {}) });
  };
  const turns: Turns = new Turns(async (text) => {
    const r = await ask({ type: "prompt", message: text });
    if (r.success !== true) throw new Error(str(r.error) ?? "pi refused the prompt");
    if (str(record(r.data).disposition) === "handled") settle(false);
  });
  const heard = (row: Json) => {
    const kind = str(row.type);
    if (kind === "response") {
      const id = str(row.id);
      const w = id ? waiting.get(id) : undefined;
      if (id && w) {
        waiting.delete(id);
        w.resolve(row);
      }
      return;
    }
    if (kind === "extension_ui_request") {
      const answer = piAnswer(row, spec.permission === "bypass");
      if (answer) proc.write(JSON.stringify(answer));
      return;
    }
    if (kind === "message_update") {
      const e = record(row.assistantMessageEvent);
      if (e.type === "text_delta") said += str(e.delta) ?? "";
      else if (e.type === "error") failed = str(record(e.error).errorMessage) ?? str(e.error) ?? str(e.reason) ?? "pi's model call failed";
      return;
    }
    if (kind === "tool_execution_start") {
      flush();
      const said = str(row.toolName) ?? "tool";
      const name = said.charAt(0).toUpperCase() + said.slice(1);
      turns.events.push({ type: "tool", id: str(row.toolCallId) ?? "", name, summary: toolSummary(name, row.args) });
      return;
    }
    if (kind === "auto_retry_end" && row.success === false) failed = str(row.finalError) ?? failed;
    else if (kind === "agent_settled") settle(row.aborted === true);
  };
  const reading = (async () => {
    for await (const line of proc.lines) {
      let row: unknown;
      try {
        row = JSON.parse(line);
      } catch {
        // pi writes only protocol records to stdout; a stray line is skipped, not fatal.
        continue;
      }
      heard(record(row));
    }
    for (const w of waiting.values()) w.reject(new Error("pi exited"));
    waiting.clear();
  })();
  void (async () => {
    try {
      const state = record((await ask({ type: "get_state" })).data);
      sessionId = str(state.sessionId) ?? spec.resume;
      const model = str(record(state.model).id) ?? spec.model;
      turns.events.push({ type: "started", sessionId: sessionId ?? "", ...(model ? { model } : {}) });
      turns.start();
    } catch (err) {
      turns.events.push({ type: "turn-end", ok: false, error: err instanceof Error ? err.message : String(err) });
      proc.kill("SIGTERM");
    }
  })();
  turns.send(spec.brief);
  closeOnExit(proc, turns.events, reading);
  return {
    provider: "pi",
    capabilities: { queue: true, interrupt: true, resume: true },
    events: turns.events,
    send: (text) => turns.send(text),
    interrupt: async () => {
      proc.write(JSON.stringify({ type: "abort" }));
    },
    stop: () => stopProcess(proc),
    sessionId: () => sessionId,
  };
}
