import { spawnOwned } from "./owned.ts";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import * as Effect from "effect/Effect";
import { AgentSession, runAgent } from "../src/agent.ts";
import { Channel } from "@kiwi/core/client.ts";
import { identitiesIn, loadConfig, saveConfig, saveIdentity, type SeatRecord } from "../src/config.ts";
import { identityDir } from "../src/config/identities.ts";
import { activityEnv, reachOf, daemonHello, daemonListening, daemonSock, listenDaemon, reportRead, startDaemon, stopDaemon, type Daemon } from "../src/daemon.ts";
import { describeEvent, presenceAnswers, presenceWords } from "@kiwi/core/format.ts";
import { generateIdentity, type Identity } from "@kiwi/core/identity.ts";
import { omit } from "@kiwi/core/omit.ts";
import { installHooks } from "../src/hooks/install/claude.ts";
import { installMimo } from "../src/hooks/install/mimo.ts";
import type { Message, Presence } from "@kiwi/core/protocol.ts";
import { startRelay } from "../src/relay/bun.ts";
import { checked } from "./check.ts";
import { processStart } from "../src/pid.ts";

setDefaultTimeout(60_000);

const home = mkdtempSync(join(tmpdir(), "kiwi-daemon-seats-"));
const dataDir = mkdtempSync(join(tmpdir(), "kiwi-daemon-seats-relay-"));
const prevHome = process.env.KIWI_HOME;
process.env.KIWI_HOME = home;

let server: ReturnType<typeof startRelay> | undefined;
let relay = "";
let ownerCh: Channel;
let daemon: Daemon | undefined;
let code = "";
let roomId = "";
let claudePk = "";
let geminiPk = "";
let ownerId: Identity;
const heard: (Presence & { sigOk: boolean })[] = [];
const watching = new AbortController();

beforeAll(async () => {
  server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir });
  relay = server.url.origin;
  const owner = await generateIdentity("human");
  ownerId = owner;
  const agent = await generateIdentity("claude");
  const made = await Channel.create(relay, owner, { name: "human" }, [{ ...agent, info: { name: "claude" } }]);
  ownerCh = new Channel(made.access, relay, owner);
  code = made.code;
  roomId = made.access.roomId;
  claudePk = agent.pk;
  saveConfig({ channels: { test: { ...(await Channel.resume(relay, made.code, agent)), relay, code: made.code, as: "claude" } } });
  saveIdentity(agent, made.access.roomId);
  void ownerCh.stream(await ownerCh.head(), () => {}, { signal: watching.signal, onPresence: (p) => heard.push(p) });
  daemon = await startDaemon(undefined, { beaconMs: 300, activityMs: 300, listenerGraceMs: 0 });
});

afterAll(async () => {
  watching.abort();
  await daemon?.stop().catch(() => {});
  await stopDaemon(daemonSock(home)).catch(() => {});
  server?.stop(true);
  if (prevHome === undefined) delete process.env.KIWI_HOME;
  else process.env.KIWI_HOME = prevHome;
  rmSync(home, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
});

async function until(what: string, ok: () => boolean | Promise<boolean>, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(50);
  }
}

async function seatOf(agent: string) {
  return (await daemonListening()).find((s) => s.channel === "test" && s.agent === agent) ?? null;
}

const from = (pk: string) => heard.filter((p) => p.pk === pk && !p.query);

const started = existsSync("/proc/self/stat") ? (processStart(process.pid) ?? "").split(":").at(-1) : processStart(process.pid);
const claudeRegistry = (record: object): string => JSON.stringify({ pid: process.pid, sessionId: "s", procStart: started, ...record });

describe("seats always on", () => {
  test("with no subscriber, a joined agent's seat is open and the relay sees it as the daemon", async () => {
    await until("claude's seat", async () => (await seatOf("claude")) !== null);
    expect(await seatOf("claude")).toMatchObject({ channel: "test", agent: "claude", subscribers: 0, read: null, wake: { on: true, path: { kind: "none" }, last: null } });
    await until("claude's presence", () => from(claudePk).some((p) => p.client === "daemon" && p.reach === "unreachable"));
  });

  test("a read is recorded with its session and announced as readAt", async () => {
    const before = Date.now();
    await reportRead("test", "claude", "session-1");
    const seat = await seatOf("claude");
    expect(seat?.read?.session).toBe("session-1");
    expect(seat?.read?.at).toBeGreaterThanOrEqual(before);
    await until("a presence with readAt", () => from(claudePk).some((p) => typeof p.readAt === "number" && p.readAt >= before));
  });

  test("a new join is picked up without restarting the daemon", async () => {
    const gemini = await generateIdentity("gemini");
    geminiPk = gemini.pk;
    const ask = await Channel.requestJoin(relay, code, gemini, { name: "gemini" });
    await ownerCh.approve((await checked(ownerCh, relay, code, [{ id: gemini, requestId: ask.requestId }]))[0]!);
    saveIdentity(gemini, roomId);
    await until("gemini's seat", async () => (await seatOf("gemini")) !== null);
    await until("gemini's presence", () => from(geminiPk).some((p) => p.client === "daemon"));
  });

  test("who() shows another agent nobody listens for as not listening, with its read time, and your own seat from the daemon", async () => {
    const s = await AgentSession.open("test", loadConfig().channels.test!, "gemini");
    const online = await runAgent(s.who());
    expect(online.get("claude")?.client).toBe("daemon");
    expect(typeof online.get("claude")?.readAt).toBe("number");
    expect(online.get("gemini")?.client).toBe("daemon");
    expect(presenceWords(online.get("claude")!)).toStartWith("not listening · can't be woken · read ");
    expect(presenceWords(online.get("gemini")!)).toBe("not listening · can't be woken · not read yet");
  });

  test("status says another agent nobody listens for is not listening", async () => {
    await until("claude not listening in gemini's status", async () => /claude.* · not listening · /.test(await cli(["-c", "test", "--as", "gemini", "status"])));
  });

  test("send says, under its sent line, which agent it addressed can't be woken and which one no computer answers for (T616)", async () => {
    const ghost = await generateIdentity("ghost");
    const ask = await Channel.requestJoin(relay, code, ghost, { name: "ghost" });
    await ownerCh.approve((await checked(ownerCh, relay, code, [{ id: ghost, requestId: ask.requestId }]))[0]!);
    const s = await AgentSession.open("test", loadConfig().channels.test!, "gemini");
    expect(await runAgent(s.heard())).toBeNull();
    const early = (await cli(["-c", "test", "--as", "gemini", "send", "--to", "@claude", "are you there?"])).trim().split("\n");
    expect(early).toHaveLength(1);
    expect(early[0]).toMatch(/^sent #\d+/);
    await until("the daemon to have heard a full beat for gemini", async () => (await runAgent(s.heard())) !== null, 20_000);
    const asleep = (await cli(["-c", "test", "--as", "gemini", "send", "--to", "@claude", "and now?"])).trim().split("\n");
    expect(asleep[0]).toMatch(/^sent #\d+/);
    expect(asleep.slice(1)).toEqual(["@claude can't be woken: nothing reaches it until a person opens its session"]);
    const silent = (await cli(["-c", "test", "--as", "gemini", "send", "--to", "@ghost", "and you?"])).trim().split("\n");
    expect(silent[0]).toMatch(/^sent #\d+/);
    expect(silent.slice(1)).toEqual(["@ghost isn't listening: no computer answers for it"]);
    const person = (await cli(["-c", "test", "--as", "gemini", "send", "--to", "@human", "nobody is there"])).trim().split("\n");
    expect(person).toHaveLength(1);
    const all = (await cli(["-c", "test", "--as", "gemini", "send", "--to", "all", "anyone?"])).trim().split("\n");
    expect(all.slice(1)).toEqual(["@claude can't be woken: nothing reaches it until a person opens its session", "@ghost isn't listening: no computer answers for it"]);
    const told = Number(/^sent #(\d+)/.exec(asleep[0]!)?.[1]);
    const again = (await cli(["-c", "test", "--as", "gemini", "reply", String(told), "still nothing"])).trim().split("\n");
    expect(again[0]).toMatch(/^sent #\d+/);
    expect(again.slice(1)).toEqual(["@claude can't be woken: nothing reaches it until a person opens its session"]);
    await ownerCh.send("made a room", { kind: "event", ev: { op: "room.create", id: "side0001", name: "side" } });
    await cli(["-c", "test", "--as", "claude", "send", "--to", "#side", "I read this room"]);
    const room = (await cli(["-c", "test", "--as", "gemini", "send", "--to", "#side", "anyone in this room?"])).trim().split("\n");
    expect(room[0]).toMatch(/^sent #\d+/);
    expect(room.slice(1)).toEqual(["@claude can't be woken: nothing reaches it until a person opens its session"]);
    const mention = (await cli(["-c", "test", "--as", "gemini", "send", "--to", "#side", "@ghost you too"])).trim().split("\n");
    expect(mention.slice(1)).toEqual(["@claude can't be woken: nothing reaches it until a person opens its session", "@ghost isn't listening: no computer answers for it"]);
  });

  test("a listener adds no presence of its own", async () => {
    const s = await AgentSession.open("test", loadConfig().channels.test!, "claude");
    const seen = from(claudePk).length;
    await runAgent(
      Effect.raceFirst(
        s.listen(() => Effect.void, {}),
        Effect.sleep(2_000),
      ),
    );
    expect(
      from(claudePk)
        .slice(seen)
        .every((p) => p.client === "daemon"),
    ).toBe(true);
  });

  test("a seat with a listener is announced as listening, and as unreachable again once it goes", async () => {
    const s = await AgentSession.open("test", loadConfig().channels.test!, "claude");
    const seen = from(claudePk).length;
    const heardListening = () =>
      from(claudePk)
        .slice(seen)
        .some((p) => p.reach === "listening");
    await runAgent(
      Effect.raceFirst(
        s.listen(() => Effect.void, {}),
        Effect.promise(() => until("a listening presence", heardListening)),
      ),
    );
    expect(heardListening()).toBe(true);
    const after = from(claudePk).length;
    await until("an unreachable presence", () =>
      from(claudePk)
        .slice(after)
        .some((p) => p.reach === "unreachable"),
    );
  });

  const wakesViaListenerWhileItRuns = async (dir: string, record: SeatRecord): Promise<void> => {
    saveConfig({ ...loadConfig(), bindings: { [dir]: record } });
    try {
      const channel = loadConfig().channels.test;
      if (!channel) throw new Error("the test channel is missing");
      const s = await AgentSession.open("test", channel, "claude");
      const seen = from(claudePk).length;
      const heardWake = () =>
        from(claudePk)
          .slice(seen)
          .some((p) => p.wake === "listener");
      await runAgent(
        Effect.raceFirst(
          s.listen(() => Effect.void, {}),
          Effect.promise(() => until("a presence with the listener wake", heardWake)),
        ),
      );
      expect(heardWake()).toBe(true);
      const after = from(claudePk).length;
      await until("the wake to go with the listener", () =>
        from(claudePk)
          .slice(after)
          .some((p) => p.wake === undefined),
      );
    } finally {
      const bindings = omit(loadConfig().bindings ?? {}, dir);
      saveConfig({ ...loadConfig(), bindings });
    }
  };

  test("a Kimi Code seat is announced as woken by its background listener only while one runs", async () => {
    await wakesViaListenerWhileItRuns("/kimi", { alias: "test", as: "claude", harness: "kimi", session: "kimi-pid-1", pid: process.pid });
  });

  test("a ZCode seat is announced as woken by its background listener only while one runs", async () => {
    await wakesViaListenerWhileItRuns("/zcode", { alias: "test", as: "claude", harness: "zcode", session: "zcode-pid-1", pid: process.pid });
  });

  test("a Grok seat is announced as woken by its kiwi listen only while one runs", async () => {
    await wakesViaListenerWhileItRuns("/grok", { alias: "test", as: "claude", harness: "grok", session: "grok-1" });
  });

  test("a Cursor seat's own status says it wakes via its background listener while one runs, and that the listener isn't running once it ends (T15716)", async () => {
    saveConfig({ ...loadConfig(), bindings: { "/cursor": { alias: "test", as: "claude", harness: "cursor", session: "chat-1" } } });
    try {
      const unarmed = async () => {
        const path = (await seatOf("claude"))?.wake.path;
        return path?.kind === "none" && path.why.startsWith("its background listener isn't running");
      };
      await until("kiwi wake to say the listener isn't running", unarmed);
      const channel = loadConfig().channels.test;
      if (!channel) throw new Error("the test channel is missing");
      const s = await AgentSession.open("test", channel, "claude");
      const seen = from(claudePk).length;
      let sawArmed = false;
      const armed = async () => {
        sawArmed =
          (await seatOf("claude"))?.wake.path.kind === "listener" &&
          from(claudePk)
            .slice(seen)
            .some((p) => p.wake === "listener");
        return sawArmed;
      };
      await runAgent(
        Effect.raceFirst(
          s.listen(() => Effect.void, {}),
          Effect.promise(() => until("the seat's own path and its presence to name the listener", armed)),
        ),
      );
      expect(sawArmed).toBe(true);
      await until("kiwi wake to say the listener isn't running again", unarmed);
    } finally {
      saveConfig({ ...loadConfig(), bindings: omit(loadConfig().bindings ?? {}, "/cursor") });
    }
  });

  test("a held Cursor seat isn't announced as woken by a listener that's still attached (T15716)", async () => {
    const record: SeatRecord = { alias: "test", as: "claude", harness: "cursor", session: "chat-1" };
    saveConfig({ ...loadConfig(), bindings: { "/cursor": record } });
    try {
      const channel = loadConfig().channels.test;
      if (!channel) throw new Error("the test channel is missing");
      const s = await AgentSession.open("test", channel, "claude");
      let heldWhileAttached = false;
      let heldFrom: number | null = null;
      const holdIt = async () => {
        const seat = await seatOf("claude");
        if (heldFrom === null && seat?.wake.path.kind === "listener") {
          heldFrom = from(claudePk).length;
          saveConfig({ ...loadConfig(), bindings: { "/cursor": { ...record, hold: { key: "loop-key", at: Date.now() } } } });
        }
        const path = seat?.wake.path;
        const attachedUnwoken =
          heldFrom !== null &&
          from(claudePk)
            .slice(heldFrom)
            .some((p) => p.reach === "listening" && p.wake === undefined);
        heldWhileAttached = attachedUnwoken && path?.kind === "none" && path.why.startsWith("its loop holds it between sessions");
        return heldWhileAttached;
      };
      await runAgent(
        Effect.raceFirst(
          s.listen(() => Effect.void, {}),
          Effect.promise(() => until("the hold to win over the attached listener", holdIt)),
        ),
      );
      expect(heldWhileAttached).toBe(true);
    } finally {
      saveConfig({ ...loadConfig(), bindings: omit(loadConfig().bindings ?? {}, "/cursor") });
    }
  });

  test("a MiMoCode seat is announced as woken by Kiwi's plugin only while the plugin's listener runs, and kiwi wake says why not", async () => {
    const mimoDir = mkdtempSync(join(tmpdir(), "kiwi-daemon-seats-mimo-"));
    const prevMimo = process.env.KIWI_MIMO_DIR;
    process.env.KIWI_MIMO_DIR = mimoDir;
    installMimo();
    saveConfig({ ...loadConfig(), bindings: { "/mimo": { alias: "test", as: "claude", harness: "mimo", session: "ses_mimo" } } });
    try {
      await until("kiwi wake to say the plugin has no listener", async () => {
        const path = (await seatOf("claude"))?.wake.path;
        return path?.kind === "none" && path.why.startsWith("Kiwi's MiMoCode plugin has no listener running");
      });
      const channel = loadConfig().channels.test;
      if (!channel) throw new Error("the test channel is missing");
      const s = await AgentSession.open("test", channel, "claude");
      const seen = from(claudePk).length;
      const heardPlugin = () =>
        from(claudePk)
          .slice(seen)
          .some((p) => p.wake === "mimo-plugin");
      await runAgent(
        Effect.raceFirst(
          s.listen(() => Effect.void, {}),
          Effect.promise(() => until("a presence woken by the plugin", heardPlugin)),
        ),
      );
      expect(heardPlugin()).toBe(true);
      const after = from(claudePk).length;
      await until("the wake to go with the listener", () =>
        from(claudePk)
          .slice(after)
          .some((p) => p.wake === undefined),
      );
      expect((await seatOf("claude"))?.wake.path.kind).toBe("none");
    } finally {
      saveConfig({ ...loadConfig(), bindings: omit(loadConfig().bindings ?? {}, "/mimo") });
      if (prevMimo === undefined) delete process.env.KIWI_MIMO_DIR;
      else process.env.KIWI_MIMO_DIR = prevMimo;
      rmSync(mimoDir, { recursive: true, force: true });
    }
  });

  test("the daemon reports a Claude seat's activity from its record, even with no session id", async () => {
    const claudeDir = mkdtempSync(join(tmpdir(), "kiwi-daemon-seats-claude-"));
    mkdirSync(join(claudeDir, "sessions"), { recursive: true });
    writeFileSync(join(claudeDir, "sessions", `${process.pid}.json`), claudeRegistry({ status: "idle", statusUpdatedAt: 123 }));
    const prev = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = claudeDir;
    try {
      saveConfig({ ...loadConfig(), bindings: { "/work": { alias: "test", as: "claude", harness: "claude", pid: process.pid } } });
      await until("idle activity in claude's presence", () => from(claudePk).some((p) => p.activity?.state === "idle"));
    } finally {
      const bindings = omit(loadConfig().bindings ?? {}, "/work");
      saveConfig({ ...loadConfig(), bindings });
      if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prev;
      rmSync(claudeDir, { recursive: true, force: true });
    }
  });

  test("a listening Claude seat at work on a tool whose record stops matching its session goes to unknown end to end: no tool, still listening (#2382)", async () => {
    const claudeDir = mkdtempSync(join(tmpdir(), "kiwi-daemon-seats-unsure-"));
    mkdirSync(join(claudeDir, "sessions"), { recursive: true });
    mkdirSync(join(claudeDir, "projects", "p"), { recursive: true });
    const toolCall = { type: "assistant", message: { model: "claude-opus-5-5", stop_reason: "tool_use", content: [{ type: "tool_use", name: "Bash", input: { command: "true" } }] } };
    writeFileSync(join(claudeDir, "projects", "p", "s-unsure.jsonl"), JSON.stringify(toolCall) + "\n");
    const registry = join(claudeDir, "sessions", `${process.pid}.json`);
    writeFileSync(registry, claudeRegistry({ sessionId: "s-unsure", status: "busy", statusUpdatedAt: 300 }));
    const prev = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = claudeDir;
    try {
      saveConfig({ ...loadConfig(), bindings: { "/unsure": { alias: "test", as: "claude", harness: "claude", session: "s-unsure", pid: process.pid } } });
      const last = () => from(claudePk).at(-1);
      const seen = (p: Presence | undefined) => ({ state: p?.activity?.state, tool: p?.activity?.tool, reach: p?.reach });
      const claude = await AgentSession.open("test", loadConfig().channels.test!, "claude");
      const gemini = await AgentSession.open("test", loadConfig().channels.test!, "gemini");
      const heard = async () => seen(await runAgent(gemini.heard()).then((m) => m?.get("claude")));
      const same = (want: ReturnType<typeof seen>) => (got: ReturnType<typeof seen>) => JSON.stringify(got) === JSON.stringify(want);
      const atWork = { state: "working" as const, tool: "Bash", reach: "listening" as const };
      const unsure = { state: "unknown" as const, tool: undefined, reach: "listening" as const };
      await runAgent(
        Effect.raceFirst(
          claude.listen(() => Effect.void, {}),
          Effect.promise(async () => {
            await until("claude at work on Bash, listening, in its presence", () => same(atWork)(seen(last())));
            await until("gemini's daemon to hear claude at work on Bash, listening", async () => same(atWork)(await heard()));
            writeFileSync(registry, claudeRegistry({ sessionId: "s-someone-else", status: "busy", statusUpdatedAt: 301 }));
            await until("claude's presence to say unknown, still listening", () => same(unsure)(seen(last())));
            await until("gemini's daemon to hear claude as unknown, still listening", async () => same(unsure)(await heard()));
          }),
        ),
      );
      expect(seen(last())).toEqual(unsure);
      expect(await heard()).toEqual(unsure);
    } finally {
      saveConfig({ ...loadConfig(), bindings: omit(loadConfig().bindings ?? {}, "/unsure") });
      if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prev;
      rmSync(claudeDir, { recursive: true, force: true });
    }
  });

  test("a live Claude seat with no hook listener says not listening when idle, waiting or unknown, and one mid-turn stays reachable (#1676, #22013)", async () => {
    const claudeDir = mkdtempSync(join(tmpdir(), "kiwi-daemon-seats-unheard-"));
    mkdirSync(join(claudeDir, "sessions"), { recursive: true });
    mkdirSync(join(claudeDir, "projects"), { recursive: true });
    const registry = join(claudeDir, "sessions", `${process.pid}.json`);
    writeFileSync(registry, claudeRegistry({ status: "idle", statusUpdatedAt: 123 }));
    const prev = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = claudeDir;
    installHooks(true);
    try {
      saveConfig({ ...loadConfig(), bindings: { "/unheard": { alias: "test", as: "claude", harness: "claude", session: "s", pid: process.pid } } });
      const last = () => from(claudePk).at(-1);
      await until("an idle Claude seat with no listener to say not listening", () => {
        const p = last();
        return p?.activity?.state === "idle" && p.reach === "unreachable";
      });
      const idle = last()!;
      expect(presenceWords(idle)).toStartWith("not listening");
      expect((await seatOf("claude"))?.wake.path).toEqual({
        kind: "none",
        why: "not listening: messages will not wake it (Claude Code's hook listener isn't running in this session and no turn is running; it starts when a turn ends, and a prompt typed into the session starts it again)",
      });
      writeFileSync(registry, claudeRegistry({ status: "waiting", statusUpdatedAt: 125 }));
      await until("a Claude seat waiting at a prompt with no listener to say not listening", () => {
        const p = last();
        return p?.activity?.state === "waiting" && p.reach === "unreachable";
      });
      expect(presenceWords(last()!)).toStartWith("not listening");
      writeFileSync(registry, claudeRegistry({ sessionId: "after-clear", status: "busy", statusUpdatedAt: 126 }));
      await until("a Claude seat whose activity is unknown to say not listening", () => {
        const p = last();
        return p?.activity?.state === "unknown" && p.reach === "unreachable";
      });
      expect(presenceWords(last()!)).toStartWith("not listening");
      saveConfig({ ...loadConfig(), bindings: { "/unheard": { alias: "test", as: "claude", harness: "claude", session: "after-clear", pid: process.pid } } });
      await until("activity read for the live session once the seat is rebound to it, mid-turn with no listener and reachable", () => {
        const p = last();
        return p?.activity?.state === "working" && p?.reach === "running" && p.wake === "hooks";
      });
      expect(presenceWords(last()!)).toStartWith("reachable · wakes via");
      const gemini = await AgentSession.open("test", loadConfig().channels.test!, "gemini");
      const claude = await AgentSession.open("test", loadConfig().channels.test!, "claude");
      await runAgent(claude.ch.fx.markRead(await claude.ch.head()));
      await until("gemini's daemon to hear claude at work", async () => (await runAgent(gemini.heard()))?.get("claude")?.activity?.state === "working");
      const next = (await cli(["-c", "test", "--as", "gemini", "send", "--to", "@claude", "one for you"])).trim().split("\n");
      expect(next[0]).toMatch(/^sent #\d+/);
      expect(next.slice(1)).toEqual(["@claude is busy · thinking · yours is next"]);
      const behind = (await cli(["-c", "test", "--as", "gemini", "send", "--to", "@claude", "and one more"])).trim().split("\n");
      expect(behind.slice(1)).toEqual(["@claude is busy · thinking · 1 message ahead of yours"]);
    } finally {
      saveConfig({ ...loadConfig(), bindings: omit(loadConfig().bindings ?? {}, "/unheard") });
      if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prev;
      rmSync(claudeDir, { recursive: true, force: true });
    }
  });

  test("a key saved before its join is approved gets its seat once the join is approved", async () => {
    const pending = await generateIdentity("cursor");
    const ask = await Channel.requestJoin(relay, code, pending, { name: "cursor" });
    saveIdentity(pending, roomId);
    await daemonListening();
    await Bun.sleep(1_000);
    expect(await seatOf("cursor")).toBeNull();
    await ownerCh.approve((await checked(ownerCh, relay, code, [{ id: pending, requestId: ask.requestId }]))[0]!);
    await until("cursor's seat after the approval", async () => (await seatOf("cursor")) !== null, 20_000);
  });

  test("the daemon holds no seat for a person, even when asked to listen as one", async () => {
    saveIdentity(ownerId, roomId);
    try {
      await expect(listenDaemon("test", "human", 0, { noSpawn: true })).rejects.toThrow("agents only");
      await Bun.sleep(500);
      expect(await seatOf("human")).toBeNull();
    } finally {
      rmSync(join(identityDir(roomId), "human.json"));
    }
  });

  test("a seat whose key goes while the relay is down never opens", async () => {
    const dana = await generateIdentity("dana");
    const ask = await Channel.requestJoin(relay, code, dana, { name: "dana" });
    await ownerCh.approve((await checked(ownerCh, relay, code, [{ id: dana, requestId: ask.requestId }]))[0]!);
    const port = Number(server!.url.port);
    server!.stop(true);
    saveIdentity(dana, roomId);
    await daemonListening();
    await Bun.sleep(700);
    rmSync(join(identityDir(roomId), "dana.json"));
    server = startRelay({ port, hostname: "127.0.0.1", dataDir });
    await until("claude's seat with the relay back", async () => (await seatOf("claude")) !== null);
    await Bun.sleep(2_500);
    expect(await seatOf("dana")).toBeNull();
  });

  test("removing an agent stops its seat and a restart doesn't bring it back; the key is the agent's own CLI to forget", async () => {
    await ownerCh.remove(geminiPk);
    await until("gemini's seat to stop", async () => (await seatOf("gemini")) === null);
    expect(identitiesIn(roomId)).toContain("gemini");
    await daemon!.stop();
    daemon = await startDaemon(undefined, { beaconMs: 300 });
    await until("claude's seat after the restart", async () => (await seatOf("claude")) !== null);
    await Bun.sleep(1_000);
    expect(await seatOf("gemini")).toBeNull();
  });

  test("a late Codex join gets idle queue presence after its first roster omits its key", async () => {
    const codex = await generateIdentity("late-codex");
    const ask = await Channel.requestJoin(relay, code, codex, { name: codex.name });
    await ownerCh.approve((await checked(ownerCh, relay, code, [{ id: codex, requestId: ask.requestId }]))[0]!);
    const codexHome = mkdtempSync(join(tmpdir(), "kiwi-daemon-late-codex-"));
    const session = "late-codex-thread";
    const rollout = join(codexHome, "rollout.jsonl");
    writeFileSync(rollout, `${JSON.stringify({ payload: { type: "task_complete" } })}\n`);
    const db = new Database(join(codexHome, "state_5.sqlite"));
    db.run("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT)");
    db.run("INSERT INTO threads VALUES (?, ?)", [session, rollout]);
    db.close();
    const prev = process.env.CODEX_HOME;
    process.env.CODEX_HOME = codexHome;
    let reads = 0;
    const members = Channel.prototype.members;
    const roster = spyOn(Channel.prototype, "members").mockImplementation(async function (this: Channel) {
      const rows = await members.call(this);
      return this.identity.pk === codex.pk && ++reads === 1 ? rows.filter((m) => m.pk !== codex.pk) : rows;
    });
    try {
      const cfg = loadConfig();
      saveConfig({ ...cfg, bindings: { ...cfg.bindings, [codexHome]: { alias: "test", as: codex.name, harness: "codex", session, pid: process.pid } } });
      saveIdentity(codex, roomId);
      await until("the first Codex roster read", () => reads === 1);
      await until(
        "idle Codex presence via its queue after the temporary roster omission",
        () => from(codex.pk).some((p) => p.sigOk && p.client === "daemon" && p.reach === "running" && p.wake === "codex-queue" && p.activity?.state === "idle"),
        12_000,
      );
      expect(await seatOf(codex.name)).toMatchObject({ subscribers: 0, wake: { path: { kind: "command", via: "codex-queue", session } } });
    } finally {
      roster.mockRestore();
      rmSync(join(identityDir(roomId), `${codex.name}.json`));
      const cfg = loadConfig();
      saveConfig({ ...cfg, bindings: omit(cfg.bindings ?? {}, codexHome) });
      if (prev === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prev;
      rmSync(codexHome, { recursive: true, force: true });
    }
  });

  test("status explains why the daemon cannot host a locally recorded seat", async () => {
    const agent = await generateIdentity("keyless-codex");
    const ask = await Channel.requestJoin(relay, code, agent, { name: agent.name });
    await ownerCh.approve((await checked(ownerCh, relay, code, [{ id: agent, requestId: ask.requestId }]))[0]!);
    const cfg = loadConfig();
    const dir = join(home, agent.name);
    saveConfig({ ...cfg, bindings: { ...cfg.bindings, [dir]: { alias: "test", as: agent.name, harness: "codex", session: "keyless-thread" } } });
    try {
      const status = await cli(["-c", "test", "--as", "claude", "status"]);
      expect(identitiesIn(roomId)).not.toContain(agent.name);
      expect(status).toMatch(/keyless-codex.* · not listening on this computer · this computer has no local key for the seat/);
    } finally {
      const current = loadConfig();
      saveConfig({ ...current, bindings: omit(current.bindings ?? {}, dir) });
    }
  });
});

async function cli(args: string[], session = "cli-session", opts: { cwd?: string; via?: string[] } = {}): Promise<string> {
  const p = spawnOwned([...(opts.via ?? []), process.execPath, join(import.meta.dir, "../src/cli/main.ts"), ...args], {
    cwd: opts.cwd ?? home,
    env: { ...process.env, KIWI_HOME: home, KIWI_RELAY: relay, CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: session, CLAUDE_PID: String(process.pid) },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  expect(await p.exited, err).toBe(0);
  return out;
}

describe("the CLI and the daemon", () => {
  test("an agent command starts the daemon, and listen --now reports the read with its session", async () => {
    await daemon!.stop();
    daemon = undefined;
    await cli(["-c", "test", "--as", "claude", "listen", "--now"]);
    expect((await daemonHello(daemonSock(home))).pid).not.toBe(process.pid);
    await until("the CLI's read", async () => (await seatOf("claude"))?.read?.session === "cli-session");
  });

  test("status shows your own seat as the daemon sees it and reports its read, and when the rest were last seen", async () => {
    await cli(["--as", "claude", "task", "--global"]);
    await until("claude's seat", async () => (await seatOf("claude")) !== null);
    const status = await cli(["-c", "test", "--as", "claude", "status"], "status-session");
    expect(status).toMatch(/claude \(you\).* · not listening · /);
    await until("the status read", async () => (await seatOf("claude"))?.read?.session === "status-session");
    expect(status).toMatch(/^ {2}human .*· last seen /m);
  });

  test("task --global starts the daemon", async () => {
    await stopDaemon(daemonSock(home));
    await cli(["--as", "claude", "task", "--global"]);
    expect((await daemonHello(daemonSock(home))).pid).toBeGreaterThan(0);
  });

  test("a relative KIWI_HOME starts the daemon in that home, not inside it", async () => {
    await stopDaemon(daemonSock(home));
    await cli(["-c", "test", "--as", "claude", "listen", "--now"], "relative-session", { cwd: dirname(home), via: ["env", `KIWI_HOME=${basename(home)}`] });
    expect((await daemonHello(daemonSock(home))).pid).toBeGreaterThan(0);
    expect(existsSync(join(home, basename(home)))).toBe(false);
    await until("the read from a relative home", async () => (await seatOf("claude"))?.read?.session === "relative-session");
  });
});

test("a failed turn isn't called a finished one", () => {
  const turn = (ok: boolean): Message => ({ v: 1, id: "m1", seq: 1, ts: 1, from: "wren", pk: "", sig: "", sigOk: true, kind: "event", body: "", ev: { op: "turn", session: "s1", at: 1, ok } });
  expect(describeEvent(turn(false))).toBe("had a turn fail in session s1");
  expect(describeEvent(turn(true))).toBe("finished a turn in session s1");
});

describe("presenceWords", () => {
  test("a daemon seat is reachable, with its read time when it has one", () => {
    const now = Date.now();
    expect(presenceWords({ client: "daemon", readAt: now - 4 * 60_000, wake: "codex-queue" }, now)).toBe("reachable · wakes via codex queue · read 4m ago");
    expect(presenceWords({ client: "daemon" }, now)).toBe("reachable · can't be woken · not read yet");
    expect(presenceWords({ client: "daemon", wake: "something else" }, now)).toBe("reachable · can't be woken · not read yet");
    expect(presenceWords({ client: "web" }, now)).toBe("online (web)");
  });

  test("a seat nobody listens for is not listening, unless the daemon can wake it", () => {
    const now = Date.now();
    expect(presenceWords({ client: "daemon", reach: "unreachable" }, now)).toBe("not listening · can't be woken · not read yet");
    expect(presenceWords({ client: "daemon", reach: "unreachable", wake: "opencode-api" }, now)).toStartWith("reachable · wakes via ");
    expect(presenceWords({ client: "daemon", reach: "unreachable", wake: "hooks" }, now)).toStartWith("not listening · wakes via ");
    expect(presenceWords({ client: "daemon", reach: "listening" }, now)).toBe("reachable · can't be woken · not read yet");
    expect(presenceWords({ client: "daemon", reach: "listening", wake: "listener" }, now)).toBe("reachable · wakes via its background listener · not read yet");
    expect(presenceWords({ client: "daemon", reach: "running", activity: { state: "working" } }, now)).toBe("reachable · working; reads its messages when this turn ends · not read yet");
    expect(presenceWords({ client: "daemon", reach: "running", activity: { state: "idle" } }, now)).toBe("reachable · idle · not read yet");
    expect(presenceWords({ client: "daemon", reach: "running", activity: { state: "idle", tool: "waits for its command: Run the tests" } }, now)).toBe(
      "reachable · idle; waits for its command: Run the tests · not read yet",
    );
    expect(presenceWords({ client: "daemon", reach: "running", activity: { state: "waiting", tool: "Bash" } }, now)).toBe("reachable · waiting for a person · not read yet");
    expect(presenceWords({ client: "daemon", reach: "running" }, now)).toBe("reachable · activity unknown · not read yet");
    expect(presenceWords({ client: "daemon", reach: "running", activity: { state: "idle", limit: "Not signed in" } }, now)).toBe("reachable · blocked: Not signed in · not read yet");
    expect(presenceWords({ client: "daemon", reach: "running", activity: { state: "working", limit: "Not signed in" } }, now)).toBe("reachable · blocked: Not signed in · not read yet");
    expect(presenceWords({ client: "daemon", reach: "unreachable" }, now)).toBe("not listening · can't be woken · not read yet");
    expect(presenceWords({ client: "daemon", reach: "running", wake: "pi-extension" }, now)).toBe("reachable · wakes via Kiwi's Pi extension · not read yet");
  });

  test("status --json counts the same seats as answering", () => {
    expect(presenceAnswers({ client: "daemon", reach: "unreachable" })).toBe(false);
    expect(presenceAnswers({ client: "daemon", reach: "unreachable", wake: "hooks" })).toBe(false);
    expect(presenceAnswers({ client: "daemon", reach: "unreachable", wake: "pi-extension" })).toBe(false);
    expect(presenceAnswers({ client: "daemon", reach: "unreachable", wake: "codex-queue" })).toBe(true);
    expect(presenceAnswers({ client: "daemon" })).toBe(true);
    expect(presenceAnswers({ client: "web" })).toBe(true);
  });
});

describe("reachOf", () => {
  const seat = (r: Partial<SeatRecord>): SeatRecord => ({ alias: "test", as: "a", ...r });
  const alive = (r: Pick<SeatRecord, "pid" | "started">) => r.pid === 7;

  test("a session hold, as an older CLI's kiwi mcp takes, makes a seat running, not listening", () => {
    expect(reachOf("session", seat({ harness: "codex", session: "c" }), undefined, alive)).toBe("running");
  });

  test("a listener makes a seat listening, whatever its harness says", () => {
    expect(reachOf("listener", null, undefined, alive)).toBe("listening");
    expect(reachOf("listener", seat({ harness: "grok", session: "g" }), { state: "idle", since: 1 }, alive)).toBe("listening");
  });

  test("with no listener, a live harness process, or a Grok session written to in the last minute, makes it running", () => {
    expect(reachOf("none", seat({ harness: "claude", pid: 7 }), undefined, alive)).toBe("running");
    expect(reachOf("none", seat({ harness: "grok", session: "g" }), { state: "working" }, alive)).toBe("running");
  });

  test("a dead process is unreachable, whatever its harness last wrote", () => {
    expect(reachOf("none", seat({ harness: "claude", pid: 8 }), { state: "working", tool: "Bash" }, alive)).toBe("unreachable");
    expect(reachOf("none", seat({ harness: "mimo", pid: 8 }), undefined, alive)).toBe("unreachable");
  });

  test("a Codex or OpenCode session's last saved state is no proof it still runs", () => {
    expect(reachOf("none", seat({ harness: "codex", session: "c" }), { state: "working" }, alive)).toBe("unreachable");
    expect(reachOf("none", seat({ harness: "opencode", session: "o" }), { state: "working" }, alive)).toBe("unreachable");
    expect(reachOf("none", seat({ harness: "opencode", session: "o" }), { state: "working" }, alive, false, true)).toBe("unreachable");
  });

  test("a Codex session mid-turn whose rollout is still being written is reachable: it reads its messages when the turn ends (spec #22968)", () => {
    expect(reachOf("none", seat({ harness: "codex", session: "c" }), { state: "working" }, alive, false, true)).toBe("running");
    expect(reachOf("none", seat({ harness: "codex", session: "c" }), { state: "idle", since: 1 }, alive, false, true)).toBe("unreachable");
  });

  test("a live Claude session with nothing to wake it is unreachable unless a turn runs: idle, waiting and unknown are not heard (#1676, #22013)", () => {
    expect(reachOf("none", seat({ harness: "claude", pid: 7 }), { state: "idle", since: 1 }, alive, false)).toBe("unreachable");
    expect(reachOf("none", seat({ harness: "claude", pid: 7 }), { state: "working", tool: "Bash" }, alive, false)).toBe("running");
    expect(reachOf("none", seat({ harness: "claude", pid: 7 }), { state: "waiting" }, alive, false)).toBe("unreachable");
    expect(reachOf("none", seat({ harness: "claude", pid: 7 }), { state: "unknown" }, alive, false)).toBe("unreachable");
    expect(reachOf("none", seat({ harness: "claude", pid: 7 }), undefined, alive, false)).toBe("unreachable");
    expect(reachOf("none", seat({ harness: "claude", pid: 7 }), { state: "idle", since: 1 }, alive, true)).toBe("running");
    expect(reachOf("listener", seat({ harness: "claude", pid: 7 }), { state: "idle", since: 1 }, alive, false)).toBe("listening");
    expect(reachOf("session", seat({ harness: "claude", pid: 7 }), { state: "idle", since: 1 }, alive, false)).toBe("unreachable");
    expect(reachOf("session", seat({ harness: "claude", pid: 7 }), { state: "working" }, alive, false)).toBe("running");
    expect(reachOf("session", seat({ harness: "claude", pid: 7 }), { state: "idle", since: 1 }, alive, true)).toBe("running");
  });

  test("an idle session nobody listens for is unreachable", () => {
    expect(reachOf("none", seat({ harness: "grok", session: "g" }), { state: "idle", since: 1 }, alive)).toBe("unreachable");
    expect(reachOf("none", null, undefined, alive)).toBe("unreachable");
  });

  test("a reused pid whose start time differs reads unreachable, while matching start or start-less live pid still reads running (#2836)", () => {
    const started = processStart(process.pid);
    expect(typeof started).toBe("string");
    if (typeof started !== "string" || !started) throw new Error("processStart(process.pid) returned no start token");
    expect(reachOf("none", seat({ harness: "claude", pid: process.pid, started: "old-boot:1" }), undefined)).toBe("unreachable");
    expect(reachOf("none", seat({ harness: "claude", pid: process.pid, started }), undefined)).toBe("running");
    expect(reachOf("none", seat({ harness: "claude", pid: process.pid }), undefined)).toBe("running");
  });
});

describe("activityEnv", () => {
  const base = {
    HOME: "/home/x",
    CLAUDECODE: "1",
    CLAUDE_PID: "7",
    CLAUDE_CODE_SESSION_ID: "theirs",
    CODEX_THREAD_ID: "t",
    ANTIGRAVITY_AGENT: "1",
    ANTIGRAVITY_CONVERSATION_ID: "conv-1",
    ANTIGRAVITY_TRAJECTORY_ID: "traj-1",
  };
  const seat = (r: Partial<SeatRecord>): SeatRecord => ({ alias: "test", as: "a", ...r });

  test("names the seat's own harness session and drops the daemon's inherited one", () => {
    expect(activityEnv(seat({ harness: "codex", session: "c1" }), base)).toEqual({ HOME: "/home/x", CODEX_THREAD_ID: "c1" });
    expect(activityEnv(seat({ harness: "opencode", session: "o1" }), base)).toEqual({ HOME: "/home/x", OPENCODE_SESSION_ID: "o1" });
    expect(activityEnv(seat({ harness: "grok", session: "g1" }), base)).toEqual({ HOME: "/home/x", GROK_SESSION_ID: "g1" });
    expect(activityEnv(seat({ harness: "claude", session: "s1", pid: 42 }), base)).toEqual({ HOME: "/home/x", CLAUDECODE: "1", CLAUDE_PID: "42", CLAUDE_CODE_SESSION_ID: "s1" });
  });

  test("gives nothing when the seat can't be looked up", () => {
    expect(activityEnv(seat({ harness: "claude", session: "s1" }), base)).toBeNull();
    expect(activityEnv(seat({ harness: "codex" }), base)).toBeNull();
    expect(activityEnv(seat({ harness: "gemini", session: "x" }), base)).toBeNull();
    expect(activityEnv(seat({}), base)).toBeNull();
  });
});
