import { describe, expect, test } from "bun:test";
import { SPAWN_HARNESSES } from "@kiwi/core/spawn-harnesses.ts";
import { claudeEvents, claudeHeadlessArgv, claudeUserLine, startClaude, toolSummary } from "../src/headless/claude.ts";
import { Inbox, linesOf } from "../src/headless/process.ts";
import type { AgentEvent, AgentProcess, SessionSpec } from "../src/headless/session.ts";
import { startAgent } from "../src/headless/start.ts";

const spec = (more: Partial<SessionSpec> = {}): SessionSpec => ({ provider: "claude", bin: "/usr/bin/claude", cwd: "/work", brief: "fix the flaky test", ...more });

function fakeProcess() {
  const out = new Inbox<string>();
  const written: string[] = [];
  let exit: (code: number | null) => void = () => {};
  const signals: string[] = [];
  const proc: AgentProcess = {
    write: (line) => void written.push(line),
    closeInput: () => {},
    lines: out,
    exited: new Promise((resolve) => (exit = resolve)),
    stderrTail: () => "boom",
    kill: (signal) => {
      signals.push(signal ?? "SIGTERM");
      out.close();
      exit(143);
    },
  };
  return { proc, out, written, signals, exit: (code: number | null) => (out.close(), exit(code)) };
}

async function collect(events: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const seen: AgentEvent[] = [];
  for await (const e of events) seen.push(e);
  return seen;
}

describe("kiwi runs Claude Code headless over stream-json, the way the Agent SDK does", () => {
  test("the argv asks for stream-json both ways and carries the model, effort, mode, resume and MCP config", () => {
    expect(claudeHeadlessArgv(spec())).toEqual(["/usr/bin/claude", "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"]);
    const argv = claudeHeadlessArgv(
      spec({ model: "opus", effort: "high", permission: "accept-edits", resume: "s-1", mcp: { kiwi: { command: "kiwi", args: ["mcp"] } }, approvalTool: "mcp__kiwi__approve" }),
    );
    expect(argv.slice(7)).toEqual([
      "--resume",
      "s-1",
      "--model",
      "opus",
      "--effort",
      "high",
      "--permission-mode",
      "acceptEdits",
      "--mcp-config",
      JSON.stringify({ mcpServers: { kiwi: { command: "kiwi", args: ["mcp"] } } }),
      "--permission-prompt-tool",
      "mcp__kiwi__approve",
    ]);
    expect(claudeHeadlessArgv(spec({ permission: "default" }))).not.toContain("--permission-mode");
  });

  test("a user message is one JSON line", () => {
    expect(JSON.parse(claudeUserLine("hi"))).toEqual({ type: "user", message: { role: "user", content: "hi" } });
  });

  test("init, assistant text, tool use and the result become events; anything else is dropped", () => {
    expect(claudeEvents(JSON.stringify({ type: "system", subtype: "init", session_id: "s-9", model: "claude-opus-5-5" }))).toEqual([{ type: "started", sessionId: "s-9", model: "claude-opus-5-5" }]);
    expect(
      claudeEvents(
        JSON.stringify({
          type: "assistant",
          message: {
            content: [
              { type: "thinking", thinking: "…" },
              { type: "text", text: "Looking." },
              { type: "tool_use", id: "t1", name: "Bash", input: { command: "bun test" } },
            ],
          },
        }),
      ),
    ).toEqual([
      { type: "text", text: "Looking." },
      { type: "tool", id: "t1", name: "Bash", summary: "Bash bun test" },
    ]);
    expect(claudeEvents(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "Fixed." }))).toEqual([{ type: "turn-end", ok: true, result: "Fixed." }]);
    expect(claudeEvents(JSON.stringify({ type: "result", subtype: "error_max_turns", is_error: true, errors: ["max turns"] }))).toEqual([{ type: "turn-end", ok: false, error: "max turns" }]);
    expect(claudeEvents(JSON.stringify({ type: "result", subtype: "success", is_error: true, result: "Not signed in" }))).toEqual([
      { type: "turn-end", ok: false, result: "Not signed in", error: "Not signed in" },
    ]);
    expect(claudeEvents(JSON.stringify({ type: "stream_event" }))).toEqual([]);
    expect(claudeEvents("not json")).toEqual([]);
  });

  test("a tool's summary names what it touches, clipped", () => {
    expect(toolSummary("Read", { file_path: "src/a.ts" })).toBe("Read src/a.ts");
    expect(toolSummary("Task", {})).toBe("Task");
    expect(toolSummary("Bash", { command: "x".repeat(400) }).length).toBe(200);
  });

  test("a session sends its brief first, keeps the session id it starts with, and ends with the exit", async () => {
    const fake = fakeProcess();
    let started: { argv: string[]; cwd: string } | undefined;
    const session = startClaude(spec({ env: { KIWI_X: "1" } }), (argv, cwd, env) => {
      started = { argv, cwd };
      expect(env.KIWI_X).toBe("1");
      return fake.proc;
    });
    expect(started?.cwd).toBe("/work");
    expect(fake.written.map((l) => JSON.parse(l).message.content)).toEqual(["fix the flaky test"]);
    session.send("and add a test");
    expect(fake.written).toHaveLength(2);
    fake.out.push(JSON.stringify({ type: "system", subtype: "init", session_id: "s-2" }));
    fake.out.push(JSON.stringify({ type: "result", is_error: false, result: "done" }));
    const seen = collect(session.events);
    await Bun.sleep(0);
    expect(session.sessionId()).toBe("s-2");
    fake.exit(1);
    expect(await seen).toEqual([
      { type: "started", sessionId: "s-2" },
      { type: "turn-end", ok: true, result: "done" },
      { type: "exit", code: 1, error: "boom" },
    ]);
    expect(session.capabilities).toEqual({ queue: true, interrupt: false, resume: true });
  });

  test("stop terminates the process and returns its code", async () => {
    const fake = fakeProcess();
    const session = startClaude(spec(), () => fake.proc);
    expect(await session.stop()).toBe(143);
    expect(fake.signals).toEqual(["SIGTERM"]);
  });

  test("startAgent picks the adapter by provider", () => {
    const argv: string[][] = [];
    for (const provider of SPAWN_HARNESSES) {
      const s = startAgent(spec({ provider }), (a) => (argv.push(a), fakeProcess().proc));
      expect(s.provider).toBe(provider);
    }
    expect(argv.map((a) => a.slice(1, 3).join(" "))).toEqual(["-p --input-format", "app-server", "acp", "acp", "acp", "agent stdio", "acp", "acp", "--mode rpc", "acp"]);
  });
});

describe("a process's stdout becomes whole lines", () => {
  test("lines split across chunks are joined and blank lines dropped", async () => {
    const enc = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        for (const part of ['{"a":', '1}\n\n{"b"', ":2}\n", '{"c":3}']) c.enqueue(enc.encode(part));
        c.close();
      },
    });
    const got: string[] = [];
    for await (const l of linesOf(stream)) got.push(l);
    expect(got).toEqual(['{"a":1}', '{"b":2}', '{"c":3}']);
  });
});
