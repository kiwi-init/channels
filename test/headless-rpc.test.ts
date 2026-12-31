import { describe, expect, test } from "bun:test";
import { acpArgv, BUSY_TOO_LONG, permissionAnswer, settingsFor, startAcp } from "../src/headless/acp.ts";
import { codexArgv, codexItemEvent, codexThreadParams, startCodex } from "../src/headless/codex.ts";
import { Inbox } from "../src/headless/process.ts";
import { startAgent } from "../src/headless/start.ts";
import type { SpawnHarness } from "@kiwi/core/spawn-harnesses.ts";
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

const spec = (provider: SpawnHarness, more: Partial<SessionSpec> = {}): SessionSpec => ({ provider, bin: `/bin/${provider}`, cwd: "/work", brief: "read the channel", ...more });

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

const CONFIG = [
  { id: "model", category: "model", type: "select", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon" }, { value: "claude-opus-5-5" }] },
  { id: "thought_level", category: "thought_level", type: "select", currentValue: "high", options: [{ value: "low" }, { value: "high" }] },
];

function acpServer(more: (row: Row, say: (row: Row) => void) => boolean = () => false) {
  let n = 0;
  return server((row, say) => {
    if (more(row, say)) return;
    if (row.method === "initialize") say({ jsonrpc: "2.0", id: row.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } } } });
    else if (row.method === "session/new") say({ jsonrpc: "2.0", id: row.id, result: { sessionId: "a-1", configOptions: CONFIG } });
    else if (row.method === "session/set_config_option") say({ jsonrpc: "2.0", id: row.id, result: { configOptions: CONFIG } });
    else if (row.method === "session/prompt") {
      n++;
      const sessionId = row.params?.sessionId;
      say({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "kiwi status", kind: "execute" } } });
      say({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hel" } } } });
      say({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "child", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "noise" } } } });
      say({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `lo ${n}` } } } });
      say({ jsonrpc: "2.0", id: row.id, result: { stopReason: "end_turn" } });
    }
  });
}

describe("kiwi runs agy, opencode, kimi, grok, cursor and mimo over the Agent Client Protocol", () => {
  test("each starts its ACP server the way its docs say: grok with agent stdio, the rest with acp", () => {
    expect(acpArgv("agy", "/bin/agy")).toEqual(["/bin/agy", "acp"]);
    expect(acpArgv("opencode", "/bin/opencode")).toEqual(["/bin/opencode", "acp"]);
    expect(acpArgv("kimi", "/bin/kimi")).toEqual(["/bin/kimi", "acp"]);
    expect(acpArgv("grok", "/bin/grok")).toEqual(["/bin/grok", "agent", "stdio"]);
    expect(acpArgv("cursor", "/bin/cursor-agent")).toEqual(["/bin/cursor-agent", "acp"]);
    expect(acpArgv("mimo", "/bin/mimo")).toEqual(["/bin/mimo", "acp"]);
  });

  test("kimi, grok, cursor and mimo each run a whole ACP session: started, a tool, a reply and the turn's end", async () => {
    for (const harness of ["kimi", "grok", "cursor", "mimo"] as const) {
      const argvs: string[][] = [];
      const s = acpServer();
      const session = startAgent(spec(harness, { bin: `/bin/${harness}` }), (argv) => (argvs.push(argv), s.proc));
      expect(session.provider).toBe(harness);
      expect(await until(session.events, (e) => e.type === "turn-end")).toEqual([
        { type: "started", sessionId: "a-1" },
        { type: "tool", id: "t1", name: "execute", summary: "kiwi status" },
        { type: "text", text: "Hello 1" },
        { type: "turn-end", ok: true },
      ]);
      expect(argvs).toEqual([acpArgv(harness, `/bin/${harness}`)]);
      await session.stop();
    }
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

  test("model and effort go on the session as the config options it offers", () => {
    expect(settingsFor({ configOptions: CONFIG }, "a-1", { model: "claude-opus-5-5", effort: "low" })).toEqual({
      set: [
        { method: "session/set_config_option", params: { sessionId: "a-1", configId: "model", value: "claude-opus-5-5" } },
        { method: "session/set_config_option", params: { sessionId: "a-1", configId: "thought_level", value: "low" } },
      ],
      skipped: [],
    });
    expect(settingsFor({ configOptions: CONFIG }, "a-1", { model: "gpt-9" }).skipped).toEqual(["model gpt-9 isn't one it offers (gemini-4-neon, claude-opus-5-5)"]);
    expect(settingsFor({}, "a-1", { effort: "high" }).skipped).toEqual(["it takes no effort"]);
    expect(settingsFor({ configOptions: CONFIG }, "a-1", {})).toEqual({ set: [], skipped: [] });
  });

  test("one session: the model is set before the brief, chunks join into one reply per turn, other sessions' updates are ignored", async () => {
    const s = acpServer();
    const session = startAcp("agy", spec("agy", { model: "claude-opus-5-5", permission: "bypass" }), () => s.proc);
    expect(session.provider).toBe("agy");
    expect(await until(session.events, (e) => e.type === "turn-end")).toEqual([
      { type: "started", sessionId: "a-1", model: "claude-opus-5-5" },
      { type: "tool", id: "t1", name: "execute", summary: "kiwi status" },
      { type: "text", text: "Hello 1" },
      { type: "turn-end", ok: true },
    ]);
    session.send("again");
    expect(await until(session.events, (e) => e.type === "turn-end")).toEqual([
      { type: "tool", id: "t1", name: "execute", summary: "kiwi status" },
      { type: "text", text: "Hello 2" },
      { type: "turn-end", ok: true },
    ]);
    const methods = s.seen.map((r) => r.method).filter(Boolean);
    expect(methods.indexOf("session/set_config_option")).toBeLessThan(methods.indexOf("session/prompt"));
    expect(s.seen.filter((r) => r.method === "session/new")).toHaveLength(1);
    expect(s.seen.every((r) => r.jsonrpc === "2.0")).toBe(true);
    expect(session.sessionId()).toBe("a-1");
  });

  test("a model it doesn't offer is said in the log, and the session goes on with its own", async () => {
    const s = acpServer();
    const session = startAcp("opencode", spec("opencode", { model: "gpt-9" }), () => s.proc);
    const got = await until(session.events, (e) => e.type === "turn-end");
    expect(got[0]).toEqual({ type: "started", sessionId: "a-1" });
    expect(got[1]).toEqual({ type: "text", text: "opencode: model gpt-9 isn't one it offers (gemini-4-neon, claude-opus-5-5), so it keeps its own" });
    expect(s.seen.find((r) => r.method === "session/set_config_option")).toBeUndefined();
  });

  test("resume reopens the session without replaying it", async () => {
    const s = acpServer((row, say) => {
      if (row.method !== "session/resume") return false;
      say({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "a-old", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "old history" } } } });
      say({ jsonrpc: "2.0", id: row.id, result: {} });
      return true;
    });
    const session = startAcp("agy", spec("agy", { resume: "a-old" }), () => s.proc);
    const got = await until(session.events, (e) => e.type === "turn-end");
    expect(got[0]).toEqual({ type: "started", sessionId: "a-old" });
    expect(got.filter((e) => e.type === "text")).toEqual([{ type: "text", text: "Hello 1" }]);
    expect(s.seen.find((r) => r.method === "session/new")).toBeUndefined();
  });

  test("a session that can't be resumed starts fresh, and says so", async () => {
    const s = acpServer((row, say) => {
      if (row.method !== "session/resume") return false;
      say({ jsonrpc: "2.0", id: row.id, error: { code: -32002, message: "session not found" } });
      return true;
    });
    const session = startAcp("opencode", spec("opencode", { resume: "a-gone" }), () => s.proc);
    const got = await until(session.events, (e) => e.type === "turn-end");
    expect(got[0]).toEqual({ type: "started", sessionId: "a-1" });
    expect(got[1]).toEqual({ type: "text", text: "couldn't resume a-gone (session/resume: session not found): started a fresh session" });
  });

  const REFUSAL = "Invalid request: another turn is already in progress";
  const refusing = (times: number, message = REFUSAL) => {
    let prompts = 0;
    return acpServer((row, say) => {
      if (row.method !== "session/prompt" || ++prompts === 1 || prompts > times + 1) return false;
      say({ jsonrpc: "2.0", id: row.id, error: { code: -32600, message, data: { code: "turn.agent_busy" } } });
      return true;
    });
  };
  const promptsOf = (s: ReturnType<typeof refusing>) => s.seen.filter((r) => r.method === "session/prompt").map((r) => JSON.stringify(r.params?.prompt).slice(24, -3));
  const update = (update: Row) => ({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "a-1", update } });
  const ended = (e: AgentEvent) => e.type === "turn-end";

  test("a message refused while the agent runs a turn of its own waits for that turn (#3498)", async () => {
    const s = refusing(1);
    const session = startAcp("kimi", spec("kimi"), () => s.proc);
    await until(session.events, ended);
    session.send("look at #12");
    session.send("and #13");
    await Bun.sleep(20);
    expect(promptsOf(s)).toEqual(["read the channel", "look at #12"]);
    s.say(update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "The build is stopped." } }));
    s.say(update({ sessionUpdate: "usage_update", used: 1, size: 2 }));
    const turn = (n: number) => [
      { type: "tool", id: "t1", name: "execute", summary: "kiwi status" },
      { type: "text", text: `Hello ${n}` },
      { type: "turn-end", ok: true },
    ];
    expect(await until(session.events, ended)).toEqual([{ type: "text", text: "The build is stopped." }, { type: "own-turn" }, ...turn(2)] as AgentEvent[]);
    expect(await until(session.events, ended)).toEqual(turn(3) as AgentEvent[]);
    expect(promptsOf(s)).toEqual(["read the channel", "look at #12", "look at #12", "and #13"]);
    await session.stop();
  });

  test("a refused message is tried again when the agent never says its turn is over (#3498)", async () => {
    const s = refusing(2);
    const session = startAcp("kimi", spec("kimi"), () => s.proc, { retryMs: 5, limitMs: 60_000 });
    await until(session.events, ended);
    session.send("look at #12");
    expect((await until(session.events, ended)).at(-1)).toEqual({ type: "turn-end", ok: true });
    expect(promptsOf(s)).toHaveLength(4);
    await session.stop();
  });

  test("a message refused for too long, or for any other reason, is a failed turn (#3498)", async () => {
    for (const [provider, message, limitMs, tries, error] of [
      ["kimi", REFUSAL, 0, 2, BUSY_TOO_LONG],
      ["kimi", "not signed in", 60_000, 2, "session/prompt: not signed in"],
      ["grok", REFUSAL, 60_000, 2, `session/prompt: ${REFUSAL}`],
    ] as const) {
      const s = refusing(1, message);
      const session = startAcp(provider, spec(provider), () => s.proc, { retryMs: 5, limitMs });
      await until(session.events, ended);
      session.send("look at #12");
      expect(await until(session.events, ended)).toEqual([{ type: "turn-end", ok: false, error }]);
      expect(promptsOf(s)).toHaveLength(tries);
      await session.stop();
    }
  });

  test("an exit while a message waits is a failed turn, and the next process keeps the clock (#3498)", async () => {
    let since: number | undefined;
    const busy = { retryMs: 5, limitMs: 60_000 };
    for (let run = 0; run < 2; run++) {
      const s = refusing(9);
      const session = startAcp("kimi", spec("kimi", since ? { waitingSince: since } : {}), () => s.proc, busy);
      if (run === 0) await until(session.events, ended);
      session.send("look at #12");
      if (run === 1) await until(session.events, ended);
      await Bun.sleep(30);
      s.end(1);
      expect(await until(session.events, (e) => e.type === "exit")).toEqual([
        { type: "turn-end", ok: false, error: "session/prompt: the agent exited" },
        { type: "exit", code: 1 },
      ]);
      const sent = promptsOf(s).length;
      expect(sent).toBeGreaterThan(2);
      await Bun.sleep(20);
      expect(promptsOf(s)).toHaveLength(sent);
      since = session.waitingSince?.();
      expect(since).toBeNumber();
    }
    const s = acpServer((row, say) => {
      if (row.method !== "session/prompt") return false;
      say({ jsonrpc: "2.0", id: row.id, error: { code: -32600, message: REFUSAL } });
      return true;
    });
    const late = startAcp("kimi", spec("kimi", { waitingSince: Date.now() - 60_000 }), () => s.proc, busy);
    expect((await until(late.events, ended)).at(-1)).toEqual({ type: "turn-end", ok: false, error: BUSY_TOO_LONG });
    expect(promptsOf(s)).toHaveLength(1);
    await late.stop();
  });

  test("what the agent said on its own turn is no part of the answer (#3498)", async () => {
    let prompts = 0;
    const s = acpServer((row, say) => {
      if (row.method !== "session/prompt" || ++prompts === 1) return false;
      if (prompts === 2) say({ jsonrpc: "2.0", id: row.id, error: { code: -32600, message: REFUSAL } });
      else {
        say(update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Usage limit reached" } }));
        say({ jsonrpc: "2.0", id: row.id, result: { stopReason: "end_turn" } });
      }
      return true;
    });
    const session = startAcp("kimi", spec("kimi"), () => s.proc);
    await until(session.events, ended);
    session.send("look at #12");
    await Bun.sleep(20);
    s.say(update({ sessionUpdate: "tool_call", toolCallId: "t9", title: "make", kind: "execute" }));
    s.say(update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "The build is stopped." } }));
    s.say(update({ sessionUpdate: "usage_update", used: 1, size: 2 }));
    expect(await until(session.events, ended)).toEqual([
      { type: "tool", id: "t9", name: "execute", summary: "make" },
      { type: "text", text: "The build is stopped." },
      { type: "own-turn" },
      { type: "text", text: "Usage limit reached" },
      { type: "turn-end", ok: true },
    ]);
    await session.stop();
  });

  test("a failed handshake ends the turn with the error", async () => {
    const s = server((row, say) => {
      if (row.method === "initialize") say({ jsonrpc: "2.0", id: row.id, error: { code: -32000, message: "not signed in" } });
    });
    const session = startAcp("agy", spec("agy"), () => s.proc);
    const got = await until(session.events, (e) => e.type === "exit");
    expect(got[0]).toEqual({ type: "turn-end", ok: false, error: "initialize: not signed in" });
  });
});
