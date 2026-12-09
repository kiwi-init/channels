import { describe, expect, test } from "bun:test";
import { piAnswer, piArgv, startPi } from "../src/headless/pi.ts";
import { Inbox } from "../src/headless/process.ts";
import type { AgentEvent, AgentProcess, SessionSpec } from "../src/headless/session.ts";

type Row = Record<string, unknown>;

function piServer(opts: { handled?: boolean; fail?: string; ask?: boolean } = {}) {
  const out = new Inbox<string>();
  const seen: Row[] = [];
  let exit: (code: number | null) => void = () => {};
  let n = 0;
  const say = (row: Row) => out.push(JSON.stringify(row));
  const proc: AgentProcess = {
    write: (line) => {
      const row = JSON.parse(line) as Row;
      seen.push(row);
      queueMicrotask(() => {
        if (row.type === "get_state")
          say({
            type: "response",
            command: "get_state",
            id: row.id,
            success: true,
            data: { sessionId: "pi-1", sessionFile: "/s/pi-1.jsonl", model: { id: "claude-opus-5-5", provider: "anthropic" }, isStreaming: false },
          });
        if (row.type === "abort") say({ type: "response", command: "abort", id: row.id, success: true });
        if (row.type !== "prompt") return;
        if (opts.fail) return say({ type: "response", command: "prompt", id: row.id, success: false, error: opts.fail });
        say({ type: "response", command: "prompt", id: row.id, success: true, data: { disposition: opts.handled ? "handled" : "started" } });
        if (opts.handled) return;
        n += 1;
        say({ type: "agent_start" });
        if (opts.ask) say({ type: "extension_ui_request", id: "ui-1", method: "confirm", title: "Run rm?" });
        say({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "kiwi status" } });
        say({ type: "tool_execution_end", toolCallId: "t1", toolName: "bash", result: {}, isError: false });
        say({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Hel" } });
        say({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: `lo ${n}` } });
        say({ type: "agent_end", messages: [], willRetry: false });
        say({ type: "agent_settled", aborted: false });
      });
    },
    closeInput: () => {},
    lines: out,
    exited: new Promise((resolve) => (exit = resolve)),
    stderrTail: () => "",
    kill: () => {
      out.close();
      exit(143);
    },
  };
  return { proc, seen };
}

async function until(events: AsyncIterable<AgentEvent>, stop: (e: AgentEvent) => boolean): Promise<AgentEvent[]> {
  const got: AgentEvent[] = [];
  for await (const e of events) {
    got.push(e);
    if (stop(e)) break;
  }
  return got;
}

const spec = (more: Partial<SessionSpec> = {}): SessionSpec => ({ provider: "pi", bin: "/bin/pi", cwd: "/work", brief: "read the channel", ...more });

describe("kiwi runs pi headless over --mode rpc", () => {
  test("pi starts in rpc mode, with the model, thinking level and session it's given", () => {
    expect(piArgv(spec())).toEqual(["/bin/pi", "--mode", "rpc"]);
    expect(piArgv(spec({ model: "anthropic/claude-opus-5-5", effort: "high", resume: "pi-1" }))).toEqual([
      "/bin/pi",
      "--mode",
      "rpc",
      "--session",
      "pi-1",
      "--model",
      "anthropic/claude-opus-5-5",
      "--thinking",
      "high",
    ]);
  });

  test("one session: started with pi's own id and model, deltas join into one reply, a tool shows, and agent_settled ends the turn", async () => {
    const s = piServer();
    const session = startPi(spec(), () => s.proc);
    expect(await until(session.events, (e) => e.type === "turn-end")).toEqual([
      { type: "started", sessionId: "pi-1", model: "claude-opus-5-5" },
      { type: "tool", id: "t1", name: "Bash", summary: "Bash kiwi status" },
      { type: "text", text: "Hello 1" },
      { type: "turn-end", ok: true },
    ]);
    session.send("again");
    expect(await until(session.events, (e) => e.type === "turn-end")).toEqual([
      { type: "tool", id: "t1", name: "Bash", summary: "Bash kiwi status" },
      { type: "text", text: "Hello 2" },
      { type: "turn-end", ok: true },
    ]);
    expect(session.sessionId()).toBe("pi-1");
    expect(s.seen.filter((r) => r.type === "prompt").map((r) => r.message)).toEqual(["read the channel", "again"]);
    expect(s.seen.every((r) => typeof r.id === "string")).toBe(true);
  });

  test("a prompt pi refuses ends the turn with its error, and one it handles without a run ends it at once", async () => {
    const refused = startPi(spec(), () => piServer({ fail: "no model selected" }).proc);
    expect((await until(refused.events, (e) => e.type === "turn-end")).at(-1)).toEqual({ type: "turn-end", ok: false, error: "no model selected" });
    const handled = startPi(spec(), () => piServer({ handled: true }).proc);
    expect((await until(handled.events, (e) => e.type === "turn-end")).at(-1)).toEqual({ type: "turn-end", ok: true });
  });

  test("an extension's question is answered: confirm follows the permission, and other dialogs are dismissed", async () => {
    expect(piAnswer({ id: "u1", method: "confirm" }, true)).toEqual({ type: "extension_ui_response", id: "u1", confirmed: true });
    expect(piAnswer({ id: "u1", method: "confirm" }, false)).toEqual({ type: "extension_ui_response", id: "u1", confirmed: false });
    expect(piAnswer({ id: "u2", method: "select" }, true)).toEqual({ type: "extension_ui_response", id: "u2", cancelled: true });
    expect(piAnswer({ id: "u3", method: "notify" }, true)).toBeNull();
    const s = piServer({ ask: true });
    const session = startPi(spec({ permission: "bypass" }), () => s.proc);
    await until(session.events, (e) => e.type === "turn-end");
    expect(s.seen.find((r) => r.type === "extension_ui_response")).toEqual({ type: "extension_ui_response", id: "ui-1", confirmed: true });
  });

  test("interrupt sends abort, and stop ends the process", async () => {
    const s = piServer();
    const session = startPi(spec(), () => s.proc);
    await until(session.events, (e) => e.type === "turn-end");
    await session.interrupt();
    expect(s.seen.some((r) => r.type === "abort")).toBe(true);
    expect(await session.stop()).toBe(143);
  });
});
