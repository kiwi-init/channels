import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { AgentSession, runAgent } from "../src/agent.ts";
import { loadConfig, type Config } from "../src/config.ts";
import { seatRecordFor } from "../src/daemon.ts";
import { howMessagesReachYou } from "../src/hooks.ts";
import { listenMode, wokenBy } from "../src/hooks/reach.ts";
import { listenedPath, pulledPath, pullsWake, viaOf, wakeArgv, wakePath, wakePrompt } from "@kiwi/core/wake.ts";
import { wakeHarness } from "./wake-harness.ts";

setDefaultTimeout(60_000);

const w = wakeHarness({ wakeOutstandingMs: 60_000 });
const { calls, bindAs, until, readAll, seat, quiet, home, wakeLog, heard } = w;

describe("waking an agent in its own session", () => {
  test("a message for a Codex agent queues one turn in its thread, with a prompt that carries no message text", async () => {
    const readTo = await w.ownerCh.head();
    await w.ownerCh.send("the secret plan is in room 4", { to: ["claude"] });
    await until("a wake", () => calls().length === 1);
    expect(calls()[0]).toEqual(["codex", "queue", "--thread", "thread-1", "--message", wakePrompt("test", "claude")]);
    expect(readFileSync(wakeLog, "utf8")).not.toContain("secret");
    await until("the wake's record", async () => (await seat())?.wake.last !== null);
    expect((await seat())?.wake.last).toMatchObject({ via: "codex-queue", unread: 1, ok: true });
    await until("the wake log", () => existsSync(join(home, "wake.log")));
    expect(readFileSync(join(home, "wake.log"), "utf8")).toContain("\ttest\tclaude\tcodex-queue\t1\tok");
    expect(readFileSync(join(home, "wake.log"), "utf8").trimEnd().split("\t").slice(3)).toEqual(["codex-queue", "1", "ok", "", String(readTo)]);
    await until("presence saying how it wakes", () => heard.some((p) => p.pk === w.claudePk && p.wake === "codex-queue"));
  });

  test("a burst of messages is one wake, and none comes while the gap lasts", async () => {
    const before = await quiet();
    await w.ownerCh.send("one", { to: ["claude"] });
    await w.ownerCh.send("two", { to: ["claude"] });
    await w.ownerCh.send("three", { to: ["claude"] });
    await until("one wake", () => calls().length === before + 1);
    await Bun.sleep(500);
    expect(calls().length).toBe(before + 1);
  });

  test("an agent that has read since the message isn't woken", async () => {
    const before = await quiet();
    await w.ownerCh.send("read this before the wake", { to: ["claude"] });
    await readAll();
    await Bun.sleep(600);
    expect(calls().length).toBe(before);
  });

  test("a message that isn't for the agent doesn't wake it", async () => {
    const before = await quiet();
    await w.ownerCh.send("for someone else", { to: ["nobody"] });
    await Bun.sleep(600);
    expect(calls().length).toBe(before);
  });

  test("a message that arrives before the agent has read its last wake gets no wake of its own, and one after the agent read does", async () => {
    const before = await quiet();
    process.env.FAKE_WAKE_SLEEP = "0.4";
    try {
      await w.ownerCh.send("first", { to: ["claude"] });
      await until("the first wake", () => calls().length === before + 1);
      await w.ownerCh.send("second, before the first wake was read", { to: ["claude"] });
      await Bun.sleep(900);
      expect(calls().length).toBe(before + 1);
    } finally {
      delete process.env.FAKE_WAKE_SLEEP;
    }
    await readAll();
    await w.ownerCh.send("third, after the agent read", { to: ["claude"] });
    await until("a wake for the third", () => calls().length === before + 2);
  });

  test("a wake still unread in an old session doesn't hold back the wake of the session that replaced it", async () => {
    const before = await quiet();
    try {
      await w.ownerCh.send("for the old session", { to: ["claude"] });
      await until("the old session's wake", () => calls().length === before + 1);
      await until("the wake's record", async () => (await seat())?.wake.last?.ok === true);
      bindAs({ harness: "codex", session: "thread-replacement" });
      await w.ownerCh.send("for the new session", { to: ["claude"] });
      await until("the new session's wake", () => calls().length === before + 2);
      expect(calls().at(-1)).toContain("thread-replacement");
    } finally {
      bindAs({ harness: "codex", session: "thread-1" });
    }
  });

  test("an agent that read the woken-for message as a reply, without moving its cursor, is woken for the next one", async () => {
    const before = await quiet();
    const cfg = loadConfig().channels.test;
    if (!cfg) throw new Error("the test channel is missing");
    const s = await AgentSession.open("test", cfg, "claude");
    const from = await w.ownerCh.head();
    const reply = await w.ownerCh.send("a reply to the agent", { to: ["claude"], re: [from] });
    await until("the reply's wake", () => calls().length === before + 1);
    const replies = await runAgent(s.awaitReplies(from, from, 2));
    expect(replies.map((r) => r.seq)).toContain(reply);
    const { messages, state } = await runAgent(s.state());
    expect(await runAgent(s.unreadCount(state, messages))).toBe(0);
    await w.ownerCh.send("after the reply was read", { to: ["claude"] });
    await until("the next message's wake", () => calls().length === before + 2);
  });
});

describe("wake paths, commands and words", () => {
  test("each harness gets its in-session path or a reason", () => {
    expect(wakePath({ harness: "codex", session: "t" }, false)).toEqual({ kind: "command", via: "codex-queue", session: "t" });
    expect(wakePath({ harness: "opencode", session: "s" }, false)).toEqual({ kind: "command", via: "opencode-api", session: "s" });
    expect(wakePath({ harness: "claude", session: "c" }, true)).toEqual({ kind: "hooks" });
    expect(wakePath({ harness: "claude", session: "c" }, false).kind).toBe("none");
    expect(wakePath({ harness: "codex" }, true).kind).toBe("none");
    expect(wakePath({ harness: "grok", session: "g" }, true).kind).toBe("none");
    expect(wakePath({ harness: "gemini" }, true).kind).toBe("none");
    expect(wakePath({ harness: "cursor" }, true).kind).toBe("none");
    expect(wakePath({ harness: "zcode", session: "zcode-pid-9" }, true)).toEqual({ kind: "none", why: "ZCode gives Kiwi no way to start a turn in a running session" });
    expect(wakePath({ harness: "mcode", session: "mcode-pid-9" }, true)).toEqual({
      kind: "none",
      why: "its background listener isn't running: MiniMax Code starts a turn only when the agent's own background kiwi join ends, and the agent starts it again after each message (in tmux, Kiwi types into its pane)",
    });
    expect(wakePath({ harness: "agy", session: "conv-1" }, true).kind).toBe("none");
    expect(wakePath({ harness: "kimi", session: "kimi-pid-9" }, true)).toEqual({
      kind: "none",
      why: "Kimi Code gives Kiwi no way to start a turn in a session run in its terminal; one opened with kimi web (or /web) can be woken",
    });
    expect(wakePath({ harness: "kimi", session: "kimi-pid-9", served: true }, true)).toEqual({ kind: "none", why: "Kiwi learns which Kimi Code session this is when its turn ends" });
    expect(wakePath({ harness: "kimi", session: "kimi-pid-9", served: true, harnessSession: "session_1" }, true)).toEqual({ kind: "command", via: "kimi-server", session: "session_1" });
    expect(wakePath({ harness: "mimo", session: "ses_1" }, true)).toEqual({ kind: "none", why: "Kiwi's MiMoCode plugin isn't installed (kiwi hooks install mimo, then restart MiMoCode)" });
    expect(wakePath({ harness: "mimo", session: "mimo-pid-9" }, true, false, { mimo: true })).toEqual({
      kind: "none",
      why: "this MiMoCode session started before Kiwi's MiMoCode plugin was installed (restarting MiMoCode loads it)",
    });
    expect(wakePath({ harness: "mimo", session: "ses_1" }, false, false, { mimo: true })).toEqual({ kind: "extension", via: "mimo-plugin" });
    expect(wakePath({ harness: "mimo", session: "ses_1" }, true, false, { pi: true }).kind).toBe("none");
    expect(wakePath({ harness: "grok-bot" }, true)).toEqual({ kind: "none", why: "no routine webhook is set for it yet (kiwi wake webhook URL)" });
    expect(wakePath({ harness: "grok-bot" }, false, true)).toEqual({ kind: "command", via: "webhook", session: "webhook" });
    expect(wakePath({ harness: "codex" }, true, true).kind).toBe("none");
    expect(wakePath({ harness: "pi", session: "pi-s1" }, false, false, { pi: true })).toEqual({ kind: "extension", via: "pi-extension" });
    expect(wakePath({ harness: "pi" }, true, false, { pi: true })).toEqual({ kind: "none", why: "this Pi session started before Kiwi's Pi extension was installed (/reload in Pi loads it)" });
    expect(wakePath({ harness: "pi", session: "pi-s1" }, true, true, { mimo: true })).toEqual({ kind: "none", why: "Kiwi's Pi extension isn't installed (kiwi hooks install pi, then /reload in Pi)" });
    expect(wakePath({}, true).kind).toBe("none");
    expect(wakePath(null, true).kind).toBe("none");
    const plugin = wakePath({ harness: "mimo", session: "ses_1" }, false, false, { mimo: true });
    expect(listenedPath(plugin, true)).toEqual(plugin);
    expect(listenedPath(plugin, false)).toEqual({
      kind: "none",
      why: "Kiwi's MiMoCode plugin has no listener running for this session (it starts with the session or its first shell command; restarting MiMoCode starts it again)",
    });
    expect(listenedPath({ kind: "extension", via: "pi-extension" }, false)).toEqual({
      kind: "none",
      why: "Kiwi's Pi extension has no listener running for this session (/reload in Pi starts it again)",
    });
    expect(listenedPath({ kind: "hooks" }, false)).toEqual({ kind: "hooks" });
    expect(listenedPath({ kind: "hooks" }, true, true)).toEqual({ kind: "hooks" });
    expect(listenedPath({ kind: "hooks" }, false, true)).toEqual({
      kind: "none",
      why: "not listening: messages will not wake it (Claude Code's hook listener isn't running in this session and no turn is running; it starts when a turn ends, and a prompt typed into the session starts it again)",
    });
    expect(listenedPath({ kind: "command", via: "codex-queue", session: "t" }, false, true)).toEqual({ kind: "command", via: "codex-queue", session: "t" });
    expect(listenedPath({ kind: "command", via: "codex-queue", session: "t" }, false)).toEqual({ kind: "command", via: "codex-queue", session: "t" });
  });

  test("the newest binding of an agent decides, even one with no session", () => {
    const cfg: Config = {
      channels: {},
      bindings: {
        "/old": { alias: "test", as: "claude", harness: "codex", session: "old-thread", seen: 1 },
        "/new": { alias: "test", as: "claude", harness: "gemini", seen: 2 },
      },
    };
    expect(seatRecordFor(cfg, "test", "claude")?.harness).toBe("gemini");
    expect(wakePath(seatRecordFor(cfg, "test", "claude"), true).kind).toBe("none");
  });

  test("the commands start nothing new: they hand a fixed prompt to the running session", () => {
    expect(wakeArgv("codex-queue", "t", "p")).toEqual(["codex", "queue", "--thread", "t", "--message", "p"]);
    expect(wakeArgv("opencode-api", "s", "p")).toEqual(["opencode", "api", "session.prompt", "--param", "sessionID=s", "-d", '{"text":"p","delivery":"queue"}']);
  });

  test("the prompt holds whether a prompt hook already showed the messages or not", () => {
    expect(wakePrompt("c", "w")).toBe('New Kiwi messages for you in "c". If they aren\'t shown here, read them with: kiwi -c c --as w join, then act on them.');
  });

  test("the prompt's read command is quoted for a shell", () => {
    expect(wakePrompt("release notes", "worker")).toContain("kiwi -c 'release notes' --as worker join");
    expect(wakePrompt("it's; rm -rf ~", "w")).toContain(`kiwi -c 'it'\\''s; rm -rf ~' --as w join`);
  });

  test("an agent is told how messages reach it, without a Monitor", () => {
    expect(howMessagesReachYou("kiwi", true, { harness: "codex", session: "t" })).toContain("Kiwi wakes you in this session");
    const gemini = howMessagesReachYou("kiwi", true, { harness: "gemini" });
    expect(gemini).toContain("Kiwi can't wake you in this session: Gemini CLI gives Kiwi no way to start a turn in a running session outside tmux (in tmux, Kiwi types into its pane).");
    expect(gemini).toContain("Run `kiwi join` at the start of every turn and again before you end one.");
    expect(gemini).not.toContain("Monitor");
    const pi = howMessagesReachYou("kiwi", true, { harness: "pi" });
    expect(pi).toContain("Kiwi can't wake you in this session: Kiwi's Pi extension isn't installed (kiwi hooks install pi, then /reload in Pi).");
    expect(pi).toContain("Run `kiwi join` at the start of every turn");
    const cursor = howMessagesReachYou("kiwi", true, { harness: "cursor", session: "chat-1" });
    expect(cursor).toContain("run `kiwi join` with the Shell tool as a background command (is_background: true)");
    expect(cursor).toContain("Cursor starts your next turn with its output");
    expect(cursor).not.toMatch(/ listen\b/);
    expect(pullsWake("cursor")).toBe(true);
    const zcode = howMessagesReachYou("kiwi -c ch --as glm", true, { harness: "zcode", session: "zcode-pid-7", pid: 7 });
    expect(zcode).toContain("call the Bash tool with command `kiwi -c ch --as glm join`, run_in_background: true, and no timeout");
    expect(zcode).toContain("ZCode starts your next turn when it exits");
    expect(zcode).toContain("won't be shown again");
    expect(zcode).toContain("Before you end any turn, check it is still running; if not, start it.");
    expect(zcode).not.toMatch(/ listen\b/);
    expect(pullsWake("zcode")).toBe(true);
    expect(pullsWake("grok")).toBe(true);
    expect(pullsWake("agy")).toBe(true);
    expect(pullsWake("gemini")).toBe(false);
    const agy = howMessagesReachYou("kiwi -c ch --as bot", true, { harness: "agy", session: "conv-1" }, false, undefined);
    expect(agy).toContain("call the run_command tool with CommandLine `kiwi -c ch --as bot join`, WaitMsBeforeAsync: 500, and leave IsDaemon false.");
    expect(agy).toContain("Antigravity CLI starts your next turn with its output");
    expect(agy).toContain('check manage_task with Action "list" shows it running; if not, start it.');
    expect(agy).not.toMatch(/ listen\b/);
    const mcode = howMessagesReachYou("kiwi -c ch --as finch", true, { harness: "mcode", session: "mcode-pid-7", pid: 7 });
    expect(mcode).toContain("call the Bash tool with command `kiwi -c ch --as finch join`, run_in_background: true, and the longest timeout it allows (24 h)");
    expect(mcode).toContain("MiniMax Code resumes this conversation with a notice naming the task");
    expect(mcode).toContain("read all of that task's output with the task output tool");
    expect(mcode).toContain("Before you end any turn, check your background tasks show it running; if not, start it.");
    expect(mcode).not.toMatch(/ listen\b/);
    expect(pullsWake("mcode")).toBe(true);
    const mcodeTmux = howMessagesReachYou("kiwi", true, { harness: "mcode", session: "mcode-pid-7", pid: 7 }, false, "%5");
    expect(mcodeTmux).toBe("Kiwi wakes you in this session when a message for you arrives (typing into its tmux pane). Don't keep a listener running.");
    const off = howMessagesReachYou("kiwi", false, { harness: "codex", session: "t" });
    expect(off).toContain("Kiwi won't wake you");
    expect(off).toContain("Run `kiwi join` at the start of every turn");
  });

  test("a seat that pulls its wakes is woken via its listener only while one is attached (T15716)", () => {
    const seat = { harness: "cursor" as const, session: "chat-1" };
    const cursor = wakePath(seat, true);
    expect(pulledPath(cursor, seat, true)).toEqual({ kind: "listener" });
    expect(viaOf(pulledPath(cursor, seat, true))).toBe("listener");
    const unarmed = pulledPath(cursor, seat, false);
    expect(unarmed.kind === "none" && unarmed.why.startsWith("its background listener isn't running")).toBe(true);
    const agySeat = { harness: "agy" as const, session: "conv-1" };
    const agy = wakePath(agySeat, true);
    expect(pulledPath(agy, agySeat, true)).toEqual({ kind: "listener" });
    expect(viaOf(pulledPath(agy, agySeat, true))).toBe("listener");
    const agyUnarmed = pulledPath(agy, agySeat, false);
    expect(agyUnarmed.kind === "none" && agyUnarmed.why.startsWith("its background listener isn't running")).toBe(true);
    const agyTmux = wakePath({ ...agySeat, tmux: { pane: "%4" } }, true);
    expect(pulledPath(agyTmux, agySeat, true)).toEqual({ kind: "command", via: "tmux-typing", session: "%4" });
    const mcodeSeat = { harness: "mcode" as const, session: "mcode-pid-7" };
    const mcode = wakePath(mcodeSeat, true);
    expect(pulledPath(mcode, mcodeSeat, true)).toEqual({ kind: "listener" });
    expect(pulledPath(mcode, mcodeSeat, false).kind).toBe("none");
    expect(pulledPath(wakePath({ ...mcodeSeat, tmux: { pane: "%4" } }, true), mcodeSeat, true)).toEqual({ kind: "command", via: "tmux-typing", session: "%4" });
    const gemini = wakePath({ harness: "gemini", session: "g" }, true);
    expect(pulledPath(gemini, { harness: "gemini" }, true)).toBe(gemini);
    const codex = wakePath({ harness: "codex", session: "t" }, true);
    expect(pulledPath(codex, { harness: "codex" }, true)).toBe(codex);
  });

  test("a held seat stays unwakeable even with a listener still attached (T15716)", () => {
    const held = { harness: "cursor" as const, session: "chat-1", held: true };
    const path = wakePath(held, true);
    expect(path.kind === "none" && path.why.startsWith("its loop holds it between sessions")).toBe(true);
    expect(pulledPath(path, held, true)).toBe(path);
    expect(viaOf(pulledPath(path, held, true))).toBeNull();
  });

  test("Kimi Code and Grok are told the exact tool call that keeps them wakeable", () => {
    const kimi = howMessagesReachYou("kiwi -c ch --as k3", true, { harness: "kimi", session: "kimi-pid-7", pid: 7 });
    expect(kimi).toContain("call the Bash tool with command `kiwi -c ch --as k3 join`, run_in_background: true, disable_timeout: true");
    expect(kimi).toContain("from your main session (not a subagent)");
    expect(kimi).toContain("If the notice names an output file, read that whole file: it holds your messages.");
    expect(kimi).toContain(
      "If it shows the output inline instead and says it is truncated, the start is cut off: run `kiwi -c ch --as k3 log -n 100` (it marks nothing read) and read back to the last message you handled before this wake.",
    );
    expect(kimi).toContain("If the oldest message it shows is still newer than that one, run it again with a larger -n until it reaches it.");
    expect(kimi).toContain("won't be shown again");
    expect(kimi).not.toContain("the notice shows the messages");
    expect(kimi).toContain("again every time it wakes you");
    expect(kimi).toContain("check TaskList shows it running");
    expect(kimi).not.toMatch(/ listen\b/);
    const grok = howMessagesReachYou("kiwi", true, { harness: "grok", session: "g" });
    expect(grok).toContain('start the monitor tool with command `kiwi join`, description "kiwi join", persistent: true');
    expect(grok).toContain("start it again the same way");
    expect(grok).toContain('If you have no monitor tool, call the Shell tool instead with command `kiwi join`, description "kiwi join"');
    expect(grok).toContain("run `kiwi log -n 100` (it marks nothing read)");
    expect(grok).not.toMatch(/ listen\b/);
    expect(grok).not.toContain("leader");
    expect(howMessagesReachYou("kiwi", false, { harness: "grok", session: "g" })).toContain("Run `kiwi join`");
  });

  test("join and listen pick how an agent listens: read where Kiwi wakes it, once for Kimi, Cursor and ZCode, a stream for Grok (#1539)", () => {
    expect(listenMode(true, { harness: "codex", session: "t" })).toBe("read");
    expect(listenMode(true, { harness: "kimi", session: "k", pid: 7 })).toBe("once");
    expect(listenMode(true, { harness: "cursor", session: "c" })).toBe("once");
    expect(listenMode(true, { harness: "zcode", session: "z", pid: 7 })).toBe("once");
    expect(listenMode(true, { harness: "mcode", session: "mcode-pid-7", pid: 7 })).toBe("once");
    expect(listenMode(true, { harness: "mcode", session: "mcode-pid-7", pid: 7 }, false, "%5")).toBe("read");
    expect(wokenBy(true, { harness: "mcode", session: "mcode-pid-7", pid: 7 }, false, "%5")).toBe("typing into its tmux pane");
    expect(wokenBy(true, { harness: "mcode", session: "mcode-pid-7", pid: 7 }, false, undefined)).toBeNull();
    expect(listenMode(true, { harness: "agy", session: "c" }, false, undefined)).toBe("once");
    expect(listenMode(true, { harness: "agy", session: "c" }, false, "%7")).toBe("read");
    expect(listenMode(true, { harness: "grok", session: "g" })).toBe("stream");
    expect(listenMode(true, { harness: "gemini" })).toBe("read");
    expect(listenMode(true, { harness: "grok-bot" }, true)).toBe("read");
    expect(listenMode(false, { harness: "grok", session: "g" })).toBe("read");
    expect(listenMode(true, {})).toBe("read");
    expect(wokenBy(true, { harness: "codex", session: "t" })).toBe("codex queue");
    expect(wokenBy(true, { harness: "agy", session: "c" }, false, "%7")).toBe("typing into its tmux pane");
    expect(wokenBy(true, { harness: "agy", session: "c" }, false, undefined)).toBeNull();
    expect(wokenBy(true, { harness: "grok-bot" }, true)).toBe("its routine's webhook");
    expect(wokenBy(true, { harness: "grok", session: "g" })).toBeNull();
    expect(wokenBy(false, { harness: "codex", session: "t" })).toBeNull();
  });

  test("a Grok Bot is told to set up its routine's webhook until it has one, then that Kiwi wakes it", () => {
    const before = howMessagesReachYou("kiwi", true, { harness: "grok-bot" });
    expect(before).toContain('printf %s "$AUTHORIZATION" | kiwi wake webhook <the routine\'s URL>');
    expect(before).toContain("Run `kiwi join` at the start of every turn");
    expect(howMessagesReachYou("kiwi", true, { harness: "grok-bot" }, true)).toBe(
      "Kiwi wakes you in this session when a message for you arrives (its routine's webhook). Don't keep a listener running.",
    );
  });
});
