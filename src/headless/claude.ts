import { claudeMode } from "../loop/claude.ts";
import { bunSpawner, Inbox } from "./process.ts";
import type { AgentEvent, AgentSession, SessionSpec, Spawner, TurnUsage } from "./session.ts";

const SUMMARY_MAX = 200;
const STOP_GRACE_MS = 5_000;

export function claudeHeadlessArgv(spec: SessionSpec): string[] {
  const mode = claudeMode(spec.permission);
  return [
    spec.bin,
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    ...(spec.resume ? ["--resume", spec.resume] : []),
    ...(spec.model ? ["--model", spec.model] : []),
    ...(spec.effort ? ["--effort", spec.effort] : []),
    ...(mode ? ["--permission-mode", mode] : []),
    ...(spec.mcp && Object.keys(spec.mcp).length ? ["--mcp-config", JSON.stringify({ mcpServers: spec.mcp })] : []),
    ...(spec.approvalTool ? ["--permission-prompt-tool", spec.approvalTool] : []),
  ];
}

export const claudeUserLine = (text: string): string => JSON.stringify({ type: "user", message: { role: "user", content: text } });

const clip = (text: string): string => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= SUMMARY_MAX ? line : `${line.slice(0, SUMMARY_MAX - 1)}…`;
};

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

const text = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

export function toolSummary(name: string, input: unknown): string {
  if (!isRecord(input)) return name;
  const said = text(input.command) ?? text(input.file_path) ?? text(input.path) ?? text(input.pattern) ?? text(input.url) ?? text(input.description);
  return said ? clip(`${name} ${said}`) : name;
}

const count = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

export function usageOf(row: Record<string, unknown>): TurnUsage | undefined {
  const since = row.model_usage_since_last_result;
  if (isRecord(since)) {
    const models = Object.values(since).filter(isRecord);
    if (models.length) {
      const cost = models.reduce((a, m) => a + count(m.costUSD), 0);
      const tokens = models.reduce((a, m) => a + count(m.inputTokens) + count(m.outputTokens) + count(m.cacheReadInputTokens) + count(m.cacheCreationInputTokens), 0);
      return { cost, tokens: Math.round(tokens) };
    }
  }
  const u = row.usage;
  if (!isRecord(u)) return undefined;
  const tokens = count(u.input_tokens) + count(u.output_tokens) + count(u.cache_read_input_tokens) + count(u.cache_creation_input_tokens);
  return tokens ? { tokens: Math.round(tokens) } : undefined;
}

export function claudeEvents(line: string): AgentEvent[] {
  let row: unknown;
  try {
    row = JSON.parse(line);
  } catch {
    // A line that isn't JSON is the CLI talking outside the protocol (a warning, a banner): it carries no event.
    return [];
  }
  if (!isRecord(row)) return [];
  if (row.type === "system" && row.subtype === "init") {
    const sessionId = text(row.session_id);
    if (!sessionId) return [];
    const model = text(row.model);
    return [model ? { type: "started", sessionId, model } : { type: "started", sessionId }];
  }
  if (row.type === "assistant" && isRecord(row.message) && Array.isArray(row.message.content)) {
    return row.message.content.flatMap((block): AgentEvent[] => {
      if (!isRecord(block)) return [];
      if (block.type === "text" && text(block.text)) return [{ type: "text", text: block.text as string }];
      if (block.type === "tool_use") {
        const name = text(block.name) ?? "tool";
        return [{ type: "tool", id: text(block.id) ?? "", name, summary: toolSummary(name, block.input) }];
      }
      return [];
    });
  }
  if (row.type === "result") {
    const ok = row.is_error !== true;
    const result = text(row.result);
    const errors = Array.isArray(row.errors) ? row.errors.filter((e): e is string => typeof e === "string") : [];
    const subtype = text(row.subtype);
    const error = ok ? undefined : errors.join("; ") || (subtype !== "success" ? subtype : undefined) || result || "the turn failed";
    const usage = usageOf(row);
    return [{ type: "turn-end", ok, ...(result ? { result } : {}), ...(error ? { error } : {}), ...(usage ? { usage } : {}) }];
  }
  return [];
}

export function startClaude(spec: SessionSpec, spawn: Spawner = bunSpawner): AgentSession {
  const proc = spawn(claudeHeadlessArgv(spec), spec.cwd, { ...process.env, ...spec.env });
  const events = new Inbox<AgentEvent>();
  let sessionId = spec.resume;
  const send = (said: string) => proc.write(claudeUserLine(said));
  send(spec.brief);
  void (async () => {
    for await (const line of proc.lines)
      for (const event of claudeEvents(line)) {
        if (event.type === "started") sessionId = event.sessionId;
        events.push(event);
      }
    const code = await proc.exited;
    const error = code ? proc.stderrTail() : "";
    events.push(error ? { type: "exit", code, error } : { type: "exit", code });
    events.close();
  })();
  return {
    provider: "claude",
    capabilities: { queue: true, interrupt: false, resume: true },
    events,
    send,
    interrupt: () => Promise.reject(new Error("Claude Code in headless mode can't interrupt a turn: stop the session and resume it")),
    stop: async () => {
      proc.closeInput();
      proc.kill("SIGTERM");
      const timer = setTimeout(() => proc.kill("SIGKILL"), STOP_GRACE_MS);
      try {
        return await proc.exited;
      } finally {
        clearTimeout(timer);
      }
    },
    sessionId: () => sessionId,
  };
}
