import { describe, expect, test } from "bun:test";
import { codexArgv, codexItemEvent, codexThreadParams, startCodex } from "../src/headless/codex.ts";
import { geminiAcpArgv, permissionAnswer, startGemini } from "../src/headless/gemini.ts";
import { Inbox } from "../src/headless/process.ts";
import type { AgentEvent, AgentProcess, SessionSpec } from "../src/headless/session.ts";

type Row = { jsonrpc?: string; id?: number; method?: string; params?: { threadId?: string; [k: string]: unknown }; result?: unknown; error?: unknown; [k: string]: unknown };

function server(answer: (row: Row, say: (row: Row) => void) => void) {
  const out = new Inbox<string>();
  const seen: Row[] = [];
  let exit: (code: number | null) => void = () => {};
  const say = (row: Row) => out.push(JSON.stringify(row));
  const proc: AgentProcess = {
    write: (line) => {
      const row = JSON.parse(line) as Row;
      seen.push(row);
      queueMicrotask(() => answer(row, say));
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
  return { proc, seen, say, end: (code: number | null) => (out.close(), exit(code)) };
}

async function until(events: AsyncIterable<AgentEvent>, stop: (e: AgentEvent) => boolean): Promise<AgentEvent[]> {
  const got: AgentEvent[] = [];
  for await (const e of events) {
    got.push(e);
    if (stop(e)) break;
  }
  return got;
}

const spec = (provider: "codex" | "gemini", more: Partial<SessionSpec> = {}): SessionSpec => ({ provider, bin: `/bin/${provider}`, cwd: "/work", brief: "read the channel", ...more });

describe("kiwi runs Codex through codex app-server", () => {
  test("argv and thread params follow the permission", () => {
    expect(codexArgv(spec("codex"))).toEqual(["/bin/codex", "app-server"]);
    expect(codexThreadParams(spec("codex", { permission: "bypass", model: "gpt-5" }))).toEqual({ cwd: "/work", model: "gpt-5", approvalPolicy: "never", sandbox: "danger-full-access" });
    expect(codexThreadParams(spec("codex", { permission: "plan" })).sandbox).toBe("read-only");
    expect(codexThreadParams(spec("codex")).sandbox).toBe("workspace-write");
  });

  test("items become text and tool events", () => {
    expect(codexItemEvent({ type: "agentMessage", text: "hi" })).toEqual({ type: "text", text: "hi" });
    expect(codexItemEvent({ type: "commandExecution", id: "c1", command: "ls" })).toEqual({ type: "tool", id: "c1", name: "Bash", summary: "Bash ls" });
    expect(codexItemEvent({ type: "reasoning" })).toBeNull();
  });

  test("one long-lived thread: handshake, brief, then each message is a turn on the same thread", async () => {
    let turns = 0;
    const s = server((row, say) => {
      if (row.method === "initialize") say({ id: row.id, result: {} });
      else if (row.method === "thread/start") say({ id: row.id, result: { thread: { id: "th-1" } } });
      else if (row.method === "turn/start") {
        turns++;
        say({ id: row.id, result: { turn: { id: `tu-${turns}` } } });
        say({ method: "item/completed", params: { item: { type: "agentMessage", text: `reply ${turns}` } } });
        say({ method: "turn/completed", params: { turn: { id: `tu-${turns}`, status: "completed" } } });
      } else if (row.method === "item/commandExecution/requestApproval") return;
    });
    const session = startCodex(spec("codex", { permission: "bypass" }), () => s.proc);
    const first = await until(session.events, (e) => e.type === "turn-end");
    expect(first).toEqual([
      { type: "started", sessionId: "th-1" },
      { type: "text", text: "reply 1" },
      { type: "turn-end", ok: true },
    ]);
    session.send("new message in the channel");
    const second = await until(session.events, (e) => e.type === "turn-end");
    expect(second).toEqual([
      { type: "text", text: "reply 2" },
      { type: "turn-end", ok: true },
    ]);
    expect(s.seen.filter((r) => r.method === "thread/start")).toHaveLength(1);
    expect(s.seen.filter((r) => r.method === "turn/start").map((r) => r.params?.threadId)).toEqual(["th-1", "th-1"]);
    expect(s.seen.find((r) => r.method === "initialized")).toBeTruthy();
    expect(session.sessionId()).toBe("th-1");
  });

  test("approvals are accepted under full access and declined otherwise", async () => {
    for (const [permission, decision] of [
      ["bypass", "acceptForSession"],
      ["default", "decline"],
    ] as const) {
      const s = server(() => {});
      startCodex(spec("codex", { permission }), () => s.proc);
      s.say({ id: 77, method: "item/commandExecution/requestApproval", params: {} });
      await Bun.sleep(5);
      expect(s.seen.find((r) => r.id === 77)?.result).toEqual({ decision });
      s.end(0);
    }
  });

  test("resume reopens the thread instead of starting one", async () => {
    const s = server((row, say) => {
      if (row.method === "initialize") say({ id: row.id, result: {} });
      if (row.method === "thread/resume") say({ id: row.id, result: { thread: { id: row.params?.threadId } } });
    });
    const session = startCodex(spec("codex", { resume: "th-old" }), () => s.proc);
    expect((await until(session.events, (e) => e.type === "started"))[0]).toEqual({ type: "started", sessionId: "th-old" });
  });
});

describe("kiwi runs Gemini through gemini --acp", () => {
  test("argv carries the model", () => {
    expect(geminiAcpArgv(spec("gemini", { model: "gemini-3-pro" }))).toEqual(["/bin/gemini", "--acp", "-m", "gemini-3-pro"]);
  });

  test("permission picks the right option", () => {
    const options = [
      { kind: "allow_once", optionId: "a1" },
      { kind: "allow_always", optionId: "a2" },
      { kind: "reject_once", optionId: "r1" },
    ];
    expect(permissionAnswer({ options }, true)).toEqual({ outcome: { outcome: "selected", optionId: "a2" } });
    expect(permissionAnswer({ options }, false)).toEqual({ outcome: { outcome: "selected", optionId: "r1" } });
    expect(permissionAnswer({}, true)).toEqual({ outcome: { outcome: "cancelled" } });
  });

  test("one session: chunks join into one reply per turn, JSON-RPC 2.0 on the wire", async () => {
    let n = 0;
    const s = server((row, say) => {
      if (row.method === "initialize") say({ jsonrpc: "2.0", id: row.id, result: { protocolVersion: 1 } });
      else if (row.method === "session/new") say({ jsonrpc: "2.0", id: row.id, result: { sessionId: "g-1" } });
      else if (row.method === "session/prompt") {
        n++;
        say({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "g-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hel" } } } });
        say({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "g-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `lo ${n}` } } } });
        say({ jsonrpc: "2.0", id: row.id, result: { stopReason: "end_turn" } });
      }
    });
    const session = startGemini(spec("gemini"), () => s.proc);
    expect(await until(session.events, (e) => e.type === "turn-end")).toEqual([
      { type: "started", sessionId: "g-1" },
      { type: "text", text: "Hello 1" },
      { type: "turn-end", ok: true },
    ]);
    session.send("again");
    expect(await until(session.events, (e) => e.type === "turn-end")).toEqual([
      { type: "text", text: "Hello 2" },
      { type: "turn-end", ok: true },
    ]);
    expect(s.seen.every((r) => r.jsonrpc === "2.0")).toBe(true);
    expect(s.seen.filter((r) => r.method === "session/new")).toHaveLength(1);
  });

  test("a failed handshake ends the turn with the error", async () => {
    const s = server((row, say) => {
      if (row.method === "initialize") say({ jsonrpc: "2.0", id: row.id, error: { code: -32000, message: "not signed in" } });
    });
    const session = startGemini(spec("gemini"), () => s.proc);
    const got = await until(session.events, (e) => e.type === "exit");
    expect(got[0]).toEqual({ type: "turn-end", ok: false, error: "initialize: not signed in" });
  });
});
