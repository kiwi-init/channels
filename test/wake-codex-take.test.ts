import { spawnOwned, spawnOwnedSync } from "./owned.ts";
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { presenceWords } from "@kiwi/core/format.ts";
import { hear } from "@kiwi/channel/online.ts";
import { howHere } from "@kiwi/channel/presence.ts";
import { codexControlSocket, codexLastTurn, codexServing, resumedSession } from "../src/daemon/codex-queue.ts";
import { AgentSession } from "../src/agent.ts";
import * as Effect from "effect/Effect";
import { wakeHarness } from "./wake-harness.ts";
import { processStart } from "../src/pid.ts";

setDefaultTimeout(60_000);

const TAKE_MS = 1_500;
const w = wakeHarness({ wakeTakeMs: TAKE_MS });
const { calls, bindAs, until, readAll, seat, quiet, home } = w;

const codex = mkdtempSync("/tmp/kcx-");
const sessions = join(codex, "sessions");
const tmuxSock = join(codex, "tmux.sock");
const tuiBin = join(codex, "tui");
const rpc: string[] = [];
const presenceConns = new WeakSet<object>();
const loadedAsked: (string | null)[] = [];
type LoadedList = { pages: string[][] } | { error: string } | null;
let loadedList: LoadedList = null;
let loadedDelayMs = 0;
const loadedAnswer = (cursor: string | null): object => {
  if (loadedList === null) return { result: {} };
  if ("error" in loadedList) return { error: { code: -32000, message: loadedList.error } };
  const at = cursor === null ? 0 : Number(cursor);
  const page = loadedList.pages[at] ?? [];
  return { result: { data: page, nextCursor: at + 1 < loadedList.pages.length ? String(at + 1) : null } };
};
let hooks: Partial<Record<string, () => void | Promise<void>>> = {};
let server: ReturnType<typeof Bun.serve> | undefined;
const prevHome = process.env.CODEX_HOME;
const hasTmux = !!Bun.which("tmux");
const exactArgv = existsSync("/proc/self/cmdline");
const NO_ARGV = "(the exact command line of the Codex in its tmux window can't be read here)";
const REUSED = "01a1e000-0000-7000-8000-000000000011";
const OTHER = "01a1e000-0000-7000-8000-000000000012";

let afterUnread: (() => void) | null = null;
const opened = AgentSession.open.bind(AgentSession);
AgentSession.open = async (...args: Parameters<typeof AgentSession.open>) => {
  const session = await opened(...args);
  const unreadAt = session.unreadAt.bind(session);
  Object.defineProperty(session, "unreadAt", {
    value: (...params: Parameters<typeof session.unreadAt>) =>
      Effect.tap(unreadAt(...params), () =>
        Effect.sync(() => {
          const then = afterUnread;
          afterUnread = null;
          then?.();
        }),
      ),
  });
  return session;
};

const tmux = (...args: string[]) => spawnOwnedSync(["tmux", "-S", tmuxSock, ...args], { stdout: "pipe", stderr: "pipe" });

const thread = (id: string, events: { type: string; at: number }[]): void => {
  const rollout = join(sessions, `rollout-${id}.jsonl`);
  writeFileSync(rollout, events.map((e) => JSON.stringify({ timestamp: new Date(e.at).toISOString(), type: "event_msg", payload: { type: e.type, turn_id: `turn-${e.at}` } })).join("\n") + "\n");
  const db = new Database(join(codex, "state_5.sqlite"));
  try {
    db.run("INSERT OR REPLACE INTO threads (id, rollout_path) VALUES (?, ?)", [id, rollout]);
  } finally {
    db.close();
  }
};

const tui = (args: string): string => `${join(tuiBin, "codex")} ${args}`;

const window = (name: string, command: string): string => {
  tmux("kill-session", "-t", name);
  expect(tmux("new-session", "-d", "-s", name, "-x", "80", "-y", "20", command).exitCode).toBe(0);
  return new TextDecoder().decode(tmux("display", "-p", "-t", name, "#{pane_id}").stdout).trim();
};

const untaken = async () => (await seat())?.untaken ?? null;

beforeAll(() => {
  process.env.CODEX_HOME = codex;
  mkdirSync(sessions, { recursive: true });
  mkdirSync(join(codex, "app-server-control"), { recursive: true });
  mkdirSync(tuiBin, { recursive: true });
  writeFileSync(join(tuiBin, "codex"), "#!/bin/sh\nsleep 600\n");
  chmodSync(join(tuiBin, "codex"), 0o755);
  const db = new Database(join(codex, "state_5.sqlite"));
  db.run("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT)");
  db.close();
  server = Bun.serve({
    unix: join(codex, "app-server-control", "app-server-control.sock"),
    fetch: (req, srv) => (srv.upgrade(req, { data: undefined }) ? undefined : new Response("websocket only", { status: 400 })),
    websocket: {
      async message(ws, raw) {
        const m = JSON.parse(String(raw)) as { id?: number; method: string; params?: { cursor?: string; clientInfo?: { name?: string } } };
        if (m.method === "initialize" && m.params?.clientInfo?.name === "kiwi-presence") presenceConns.add(ws);
        if (m.method === "thread/loaded/list") loadedAsked.push(m.params?.cursor ?? null);
        if (!presenceConns.has(ws)) {
          rpc.push(m.method);
          const hook = hooks[m.method];
          delete hooks[m.method];
          await hook?.();
        }
        if (m.id === undefined) return;
        const answer = m.method === "thread/loaded/list" ? loadedAnswer(m.params?.cursor ?? null) : { result: {} };
        const delay = m.method === "thread/loaded/list" ? loadedDelayMs : 0;
        if (delay) await Bun.sleep(delay);
        ws.send(JSON.stringify({ id: m.id, ...answer }));
      },
    },
  });
});

afterAll(() => {
  server?.stop(true);
  if (hasTmux) tmux("kill-server");
  if (prevHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = prevHome;
  rmSync(codex, { recursive: true, force: true });
});

beforeEach(async () => {
  rpc.length = 0;
  loadedAsked.length = 0;
  loadedList = null;
  loadedDelayMs = 0;
  hooks = {};
  afterUnread = null;
  await quiet();
  await until("no wake-not-taken alert left from before", async () => (await untaken()) === null, 10_000);
});

const wakeOf = async (body: string): Promise<void> => {
  const before = calls().length;
  await w.ownerCh.send(body, { to: ["claude"] });
  await until("Kiwi's codex queue wake", () => calls().length > before);
};

const status = async (): Promise<string> => {
  const env: Record<string, string | undefined> = { ...process.env, KIWI_HOME: home, KIWI_RELAY: w.relay };
  for (const k of ["CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "TMUX", "TMUX_PANE"]) delete env[k];
  const p = spawnOwned([process.execPath, join(import.meta.dir, "../src/cli/main.ts"), "-c", "test", "--as", "claude", "status"], { cwd: codex, env, stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  expect(await p.exited, err).toBe(0);
  return out;
};

const wakeRows = (): string[] => (existsSync(join(home, "wake.log")) ? readFileSync(join(home, "wake.log"), "utf8").trim().split("\n") : []);

describe("the session a codex command line resumes", () => {
  test("is the first positional after resume, past options and their values, and nothing else", () => {
    const cases: [string[], string | null][] = [
      [["resume", REUSED], REUSED],
      [["resume", "-a", "never", "--search", REUSED, "a", "prompt"], REUSED],
      [["-c", "model=x", "resume", REUSED], REUSED],
      [["resume", "--model=gpt", "-mgpt", "-C", "/w", REUSED], REUSED],
      [["resume", "--", REUSED], REUSED],
      [["resume", OTHER, REUSED], OTHER],
      [["exec", "resume", REUSED], null],
      [[`resume ${REUSED}`], null],
      [["resume ", REUSED], null],
      [["resume", "--last", REUSED], null],
      [["resume", "-i", "shot.png", REUSED], null],
      [["resume", "--unknown-flag", REUSED], null],
      [["--", "resume", REUSED], null],
      [["resume"], null],
      [[], null],
    ];
    for (const [args, want] of cases) expect([args, resumedSession(args)]).toEqual([args, want]);
  });
});

describe("a Codex thread's last turn, however far back it started (spec #22968)", () => {
  test("is found past several 256 KB stretches, a line longer than one of them included", () => {
    const file = join(codex, "last-turn.jsonl");
    const event = (type: string, at: number) => `${JSON.stringify({ timestamp: new Date(at).toISOString(), type: "event_msg", payload: { type } })}\n`;
    const item = `${JSON.stringify({ timestamp: new Date().toISOString(), type: "response_item", payload: { type: "message", text: "y".repeat(2_000) } })}\n`;
    const huge = `${JSON.stringify({ timestamp: new Date().toISOString(), type: "response_item", payload: { type: "custom_tool_call_output", output: "z".repeat(300 * 1024) } })}\n`;
    const started = Date.now() - 600_000;
    writeFileSync(file, event("task_complete", started - 1_000) + event("task_started", started) + item.repeat(200) + huge + item.repeat(200));
    expect(codexLastTurn(file)).toMatchObject({ kind: "running", at: started });
    appendFileSync(file, event("task_complete", Date.now()));
    expect(codexLastTurn(file).kind).toBe("done");
    writeFileSync(file, item.repeat(400));
    expect(codexLastTurn(file)).toEqual({ kind: "none" });
  });
});

describe("a Codex wake is checked until the bound session reads it", () => {
  test("an idle seat takes a queued wake, and nothing is flagged or resumed", async () => {
    thread("01a1e000-0000-7000-8000-000000000001", [{ type: "task_complete", at: Date.now() - 60_000 }]);
    bindAs({ harness: "codex", session: "01a1e000-0000-7000-8000-000000000001" });
    await wakeOf("for an idle seat");
    expect(calls().at(-1)).toContain("01a1e000-0000-7000-8000-000000000001");
    await readAll();
    await Bun.sleep(TAKE_MS * 2 + 500);
    expect(await untaken()).toBeNull();
    expect(rpc).toEqual([]);
  });

  test("a seat whose thread changed takes its next wake, and the old thread's check leaves no alert", async () => {
    thread("01a1e000-0000-7000-8000-00000000000a", [{ type: "task_complete", at: Date.now() - 60_000 }]);
    thread("01a1e000-0000-7000-8000-00000000000b", [{ type: "task_complete", at: Date.now() - 30_000 }]);
    bindAs({ harness: "codex", session: "01a1e000-0000-7000-8000-00000000000a" });
    await wakeOf("for the thread before the restart");
    bindAs({ harness: "codex", session: "01a1e000-0000-7000-8000-00000000000b" });
    await wakeOf("for the thread after the restart");
    expect(calls().at(-1)).toContain("01a1e000-0000-7000-8000-00000000000b");
    await Bun.sleep(TAKE_MS + 500);
    await readAll();
    await Bun.sleep(TAKE_MS * 2 + 500);
    expect(await untaken()).toBeNull();
    expect(rpc).toEqual([]);
  });

  test("a wake queued behind a turn that is still writing isn't flagged; once that turn goes quiet for ten minutes, it is, with the rejoin hint", async () => {
    const id = "01a1e000-0000-7000-8000-000000000010";
    thread(id, [{ type: "task_started", at: Date.now() - 3_600_000 }]);
    const rollout = join(sessions, `rollout-${id}.jsonl`);
    const busy = setInterval(() => appendFileSync(rollout, `${JSON.stringify({ timestamp: new Date().toISOString(), type: "response_item", payload: { type: "message" } })}\n`), 200);
    try {
      bindAs({ harness: "codex", session: id });
      await wakeOf("for a seat busy in an old turn");
      await Bun.sleep(TAKE_MS * 3);
      expect(await untaken()).toBeNull();
    } finally {
      clearInterval(busy);
    }
    const quietSince = new Date(Date.now() - 11 * 60_000);
    utimesSync(rollout, quietSince, quietSince);
    await until("the wake-not-taken alert once the turn is quiet", async () => (await untaken()) !== null, TAKE_MS * 4);
    expect((await untaken())?.why).toMatch(
      new RegExp(
        `^the wake is queued behind thread ${id}'s turn that started at \\d\\d:\\d\\d UTC, before the wake, and is still running; nothing written to it since \\d\\d:\\d\\d UTC: if the session moved to another thread, run \`kiwi -c test --as claude join\``,
      ),
    );
    expect(rpc).toEqual([]);
    await readAll();
  });

  test("a wake Codex queued but no turn read shows its reason in kiwi status", async () => {
    thread("01a1e000-0000-7000-8000-00000000000c", [{ type: "task_complete", at: Date.now() - 60_000 }]);
    bindAs({ harness: "codex", session: "01a1e000-0000-7000-8000-00000000000c" });
    await wakeOf("for a session that moved on");
    await until("the wake-not-taken alert", async () => (await untaken()) !== null, TAKE_MS * 4);
    expect((await untaken())?.why).toBe(
      "Codex queued the wake for thread 01a1e000-0000-7000-8000-00000000000c but no turn read it in 2 s: if the session moved to another thread, run `kiwi -c test --as claude join` in the Codex session you use now, so Kiwi wakes that one",
    );
    await until("the alert in claude's presence", () => !!w.heard.findLast((p) => p.from === "claude")?.untaken, 10_000);
    expect(presenceWords(w.heard.findLast((p) => p.from === "claude")!)).toContain("wake not taken for ");
    expect(await status()).toMatch(/claude \(you\).* · wake not taken for .*: Codex queued the wake for thread 01a1e000-0000-7000-8000-00000000000c but no turn read it/);
    expect(rpc).toEqual([]);
    await readAll();
  });
});

describe("a Codex seat reads as wakeable only while Codex serves its thread (#2683)", () => {
  const last = () => w.heard.findLast((p) => p.from === "claude")!;
  const appHow = () => {
    const p = last();
    return howHere(hear(new Map(), p, Date.now()).get(p.pk!));
  };
  const lit = (how: ReturnType<typeof appHow>) => () => !!w.heard.findLast((p) => p.from === "claude") && appHow() === how;

  test("a thread that isn't loaded, with no client, dims and says why, with the app-server up; its wake is still queued", async () => {
    const id = "01a1e000-0000-7000-8000-000000000050";
    thread(id, [{ type: "task_complete", at: Date.now() - 60_000 }]);
    loadedList = { pages: [[OTHER], ["01a1e000-0000-7000-8000-000000000051"]] };
    bindAs({ harness: "codex", session: id });
    await until("the app dimming claude", lit(null), 15_000);
    expect(existsSync(join(codex, "app-server-control", "app-server-control.sock"))).toBe(true);
    expect(loadedAsked).toContain("1");
    expect(presenceWords(last())).toStartWith("not listening · can't be woken");
    expect(await status()).toMatch(/claude \(you\).* · not listening · can't be woken/);
    expect((await seat())?.wake.path).toEqual({ kind: "none", why: `Codex isn't serving thread ${id}: its messages queue until that thread is resumed` });
    await wakeOf("for a seat whose Codex is gone");
    expect(calls().at(-1)).toContain(id);
    await readAll();
  });

  test("a loaded thread wakes via codex queue with no client of its own, found on any page of the list", async () => {
    const id = "01a1e000-0000-7000-8000-000000000052";
    thread(id, [{ type: "task_complete", at: Date.now() - 60_000 }]);
    loadedList = { pages: [[OTHER], [id]] };
    bindAs({ harness: "codex", session: id });
    await until("the app lighting claude", lit("wakes"), 15_000);
    expect(presenceWords(last())).toStartWith("reachable · wakes via codex queue");
    expect((await seat())?.wake.path).toEqual({ kind: "command", via: "codex-queue", session: id });
  });

  test("when the app-server can't say, the seat isn't dimmed on a guess", async () => {
    const id = "01a1e000-0000-7000-8000-000000000053";
    thread(id, [{ type: "task_complete", at: Date.now() - 60_000 }]);
    loadedList = { pages: [[OTHER]] };
    bindAs({ harness: "codex", session: id });
    await until("the app dimming claude first", lit(null), 15_000);
    loadedList = { error: "the list is busy" };
    await until("the app lighting claude on an error", lit("wakes"), 15_000);
    loadedList = null;
    await Bun.sleep(4_000);
    expect(appHow()).toBe("wakes");
  });

  test.if(exactArgv)("a live client of the thread outside tmux keeps it wakeable while the thread isn't loaded", async () => {
    const id = "01a1e000-0000-7000-8000-000000000054";
    thread(id, [{ type: "task_complete", at: Date.now() - 60_000 }]);
    loadedList = { pages: [[OTHER]] };
    bindAs({ harness: "codex", session: id });
    await until("the app dimming claude", lit(null), 15_000);
    const client = spawnOwned([join(tuiBin, "codex"), "resume", id], { stdout: "ignore", stderr: "ignore" });
    try {
      await until("the app lighting claude for its client", lit("wakes"), 15_000);
    } finally {
      client.kill();
      await client.exited;
    }
    await until("the app dimming claude once the client is gone", lit(null), 15_000);
  });

  test.if(exactArgv)("a fresh idle Codex TUI serves its open rollout even before the app-server loads it", async () => {
    const id = "01a1e000-0000-7000-8000-000000000059";
    thread(id, [{ type: "task_complete", at: Date.now() - 60_000 }]);
    loadedList = { pages: [[OTHER]] };
    const dir = join(codex, "fresh-client");
    mkdirSync(dir);
    const bin = join(dir, "codex");
    const ready = join(dir, "ready");
    writeFileSync(bin, '#!/bin/sh\nexec 3>>"$1"\ntouch "$2"\nread -r line\n', { mode: 0o755 });
    const client = spawnOwned([bin, join(sessions, `rollout-${id}.jsonl`), ready], { stdin: "pipe", stdout: "ignore", stderr: "ignore" });
    try {
      await until("the fresh client opening its rollout", () => existsSync(ready));
      const started = processStart(client.pid);
      if (!started) throw new Error("the fresh client has no process start");
      const info = { pid: client.pid, started, bin };
      const socket = codexControlSocket(codex);
      expect(await codexServing(socket, id, { ...info, started: "stale" })).toEqual({ kind: "absent" });
      expect(await codexServing(socket, "other-thread", info)).toEqual({ kind: "absent" });
      bindAs({ harness: "codex", session: id, ...info });
      await until("the idle seat to wake through its queue", () => lit("running")() && last().wake === "codex-queue" && last().activity?.state === "idle");
      expect((await seat())?.wake.path).toEqual({ kind: "command", via: "codex-queue", session: id });
    } finally {
      client.kill();
      await client.exited;
    }
    await until("the app dimming claude once the fresh client is gone", lit(null), 15_000);
  });

  test("a seat Codex doesn't serve, with a wake no turn read, stays dim until its thread is loaded and a turn reads", async () => {
    const id = "01a1e000-0000-7000-8000-000000000055";
    thread(id, [{ type: "task_complete", at: Date.now() - 60_000 }]);
    loadedList = { pages: [[OTHER]] };
    bindAs({ harness: "codex", session: id });
    await wakeOf("for a seat whose Codex is gone, again");
    await until("the wake-not-taken alert", async () => (await untaken()) !== null, TAKE_MS * 4);
    await until("the app dimming claude", lit(null), 15_000);
    loadedList = { pages: [[OTHER, id]] };
    const asked = loadedAsked.length;
    await until("two refreshes after the thread loads", () => loadedAsked.length >= asked + 2, 15_000);
    expect(appHow()).toBeNull();
    expect((await seat())?.wake.path).toEqual({ kind: "none", why: `Codex serves thread ${id} again, but no turn has read the wake it missed yet` });
    await readAll();
    await until("the alert clearing once a turn reads", async () => (await untaken()) === null, 15_000);
    await until("the app lighting claude", lit("wakes"), 15_000);
  });

  test("a late answer from an older refresh can't dim a seat a newer refresh found served", async () => {
    const id = "01a1e000-0000-7000-8000-000000000057";
    thread(id, [{ type: "task_complete", at: Date.now() - 60_000 }]);
    loadedList = { pages: [[id]] };
    bindAs({ harness: "codex", session: id });
    await until("the app lighting claude", lit("wakes"), 15_000);
    const asked = loadedAsked.length;
    loadedList = { pages: [[OTHER]] };
    loadedDelayMs = 4_500;
    await until("a refresh asking while the thread is gone", () => loadedAsked.length > asked, 10_000);
    loadedList = { pages: [[id]] };
    loadedDelayMs = 0;
    const from = w.heard.length;
    await Bun.sleep(9_000);
    const since = w.heard.slice(from).filter((p) => p.from === "claude");
    expect(since.map((p) => howHere(hear(new Map(), p, Date.now()).get(p.pk!)))).not.toContain(null);
    expect(appHow()).toBe("wakes");
  });

  test("when every answer is slower than a refresh, the seat still dims once Codex stops serving it", async () => {
    const id = "01a1e000-0000-7000-8000-000000000058";
    thread(id, [{ type: "task_complete", at: Date.now() - 60_000 }]);
    loadedList = { pages: [[id]] };
    bindAs({ harness: "codex", session: id });
    await until("the app lighting claude", lit("wakes"), 15_000);
    loadedList = { pages: [[OTHER]] };
    loadedDelayMs = 4_500;
    await until("the app dimming claude through slow answers", lit(null), 20_000);
    loadedList = { pages: [[id]] };
    await until("the app lighting claude again through slow answers", lit("wakes"), 20_000);
  });

  test("a live seat on a turn gone quiet stays lit with its wake not taken, and reads it when free", async () => {
    const id = "01a1e000-0000-7000-8000-000000000056";
    thread(id, [{ type: "task_started", at: Date.now() - 3_600_000 }]);
    const quietSince = new Date(Date.now() - 11 * 60_000);
    utimesSync(join(sessions, `rollout-${id}.jsonl`), quietSince, quietSince);
    loadedList = { pages: [[id]] };
    bindAs({ harness: "codex", session: id });
    await wakeOf("for a seat busy on an old turn");
    await until("the wake-not-taken alert", async () => (await untaken()) !== null, TAKE_MS * 4);
    await until("the alert in claude's presence", () => !!last().untaken, 10_000);
    expect(appHow()).not.toBeNull();
    expect(presenceWords(last())).toContain("wake not taken for ");
    await readAll();
    await until("the alert clearing once the wake is read", async () => (await untaken()) === null, 15_000);
    expect(appHow()).not.toBeNull();
  });
});

describe("a Codex seat mid-turn is reachable, however long the turn (spec #22968)", () => {
  const last = () => w.heard.findLast((p) => p.from === "claude")!;
  const appHow = () => {
    const p = last();
    return howHere(hear(new Map(), p, Date.now()).get(p.pk!));
  };
  const rollout = (id: string) => join(sessions, `rollout-${id}.jsonl`);
  const work = (id: string, bytes: number): void => {
    const line = `${JSON.stringify({ timestamp: new Date().toISOString(), type: "response_item", payload: { type: "message", text: "x".repeat(4_000) } })}\n`;
    appendFileSync(rollout(id), line.repeat(Math.ceil(bytes / line.length)));
  };
  const turnEnds = (id: string): void =>
    appendFileSync(rollout(id), `${JSON.stringify({ timestamp: new Date().toISOString(), type: "event_msg", payload: { type: "task_complete", turn_id: "t" } })}\n`);

  test("a running turn that has written more than 256 KB since it started isn't read as finished: no alert, and the seat reads reachable", async () => {
    const id = "01a1e000-0000-7000-8000-000000000060";
    thread(id, [{ type: "task_started", at: Date.now() - 120_000 }]);
    work(id, 300 * 1024);
    loadedList = { pages: [[OTHER]] };
    bindAs({ harness: "codex", session: id });
    const busy = setInterval(() => work(id, 1_000), 200);
    try {
      await wakeOf("for a seat deep in a long turn");
      await Bun.sleep(TAKE_MS * 3);
      expect(await untaken()).toBeNull();
      await until("claude's presence as running", () => !!w.heard.findLast((p) => p.from === "claude") && appHow() === "running", 15_000);
      expect(presenceWords(last())).toStartWith("reachable · working; reads its messages when this turn ends");
      expect(await status()).toMatch(/claude \(you\).* reachable · working; reads its messages when this turn ends/);
      expect(await status()).not.toContain("not listening");
    } finally {
      clearInterval(busy);
    }
    await readAll();
  });

  test("a wake waiting on a turn that runs past the deadline is flagged only once that turn ends unread", async () => {
    const id = "01a1e000-0000-7000-8000-000000000061";
    thread(id, [{ type: "task_started", at: Date.now() - 30_000 }]);
    loadedList = { pages: [[id]] };
    bindAs({ harness: "codex", session: id });
    const busy = setInterval(() => work(id, 1_000), 200);
    try {
      await wakeOf("for a seat mid-turn");
      await Bun.sleep(TAKE_MS * 4);
      expect(await untaken()).toBeNull();
      expect(appHow()).not.toBeNull();
    } finally {
      clearInterval(busy);
    }
    turnEnds(id);
    await until("the wake-not-taken alert after the turn ended unread", async () => (await untaken()) !== null, TAKE_MS * 6);
    expect((await untaken())?.why).toContain(`Codex queued the wake for thread ${id} but no turn read it`);
    await readAll();
    await until("the alert clearing once the wake is read", async () => (await untaken()) === null, 15_000);
  });

  test("a seat whose thread is really gone still reads not listening, with the rejoin hint", async () => {
    const id = "01a1e000-0000-7000-8000-000000000062";
    loadedList = { pages: [[OTHER]] };
    bindAs({ harness: "codex", session: id });
    await wakeOf("for a seat whose thread is gone");
    await until("the wake-not-taken alert", async () => (await untaken()) !== null, TAKE_MS * 4);
    expect((await untaken())?.why).toBe(`Codex took the wake but has no record of thread ${id}: run \`kiwi -c test --as claude join\` in the Codex session you use now, so Kiwi wakes that one`);
    await until("claude dimmed", () => !!w.heard.findLast((p) => p.from === "claude") && appHow() === null, 15_000);
    const line = await status();
    expect(line).toMatch(/claude \(you\).* not listening · can't be woken/);
    expect(line).toContain("join` in the Codex session you use now");
    await readAll();
  });
});

describe.skipIf(!hasTmux)("a Codex queue paused by an interrupted turn", () => {
  test.if(!exactArgv)("stays paused where a Codex's exact command line can't be read, even in a window started after the abort", async () => {
    thread("01a1e000-0000-7000-8000-00000000000d", [
      { type: "task_started", at: Date.now() - 3_600_000 },
      { type: "turn_aborted", at: Date.now() - 3_590_000 },
    ]);
    const pane = window("restarted", tui("resume 01a1e000-0000-7000-8000-00000000000d -a never"));
    bindAs({ harness: "codex", session: "01a1e000-0000-7000-8000-00000000000d", tmux: { socket: tmuxSock, pane } });
    await wakeOf("for a session restarted where argv can't be read");
    await until("the paused alert", async () => (await untaken()) !== null, TAKE_MS * 4);
    expect((await untaken())?.why).toContain(NO_ARGV);
    await Bun.sleep(TAKE_MS * 2);
    expect(rpc).toEqual([]);
    await readAll();
  });

  test.if(exactArgv)("is resumed when the seat's own window started after the abort, and the woken turn's read clears it", async () => {
    thread("01a1e000-0000-7000-8000-00000000000d", [
      { type: "task_started", at: Date.now() - 3_600_000 },
      { type: "turn_aborted", at: Date.now() - 3_590_000 },
    ]);
    const pane = window("restarted", tui("resume 01a1e000-0000-7000-8000-00000000000d -a never"));
    bindAs({ harness: "codex", session: "01a1e000-0000-7000-8000-00000000000d", tmux: { socket: tmuxSock, pane } });
    hooks["thread/queue/start"] = () => void readAll();
    await wakeOf("for a session restarted after a shutdown");
    await until("Kiwi resuming the paused queue", () => rpc.includes("thread/queue/start"), TAKE_MS * 4);
    expect(rpc).toEqual(["initialize", "initialized", "thread/resume", "thread/queue/start"]);
    await until("the resume's row in wake.log", () => /resumed Codex/.test(wakeRows().at(-1) ?? ""));
    expect(wakeRows().at(-1)).toMatch(/\tcodex-queue\t\d+\tok\tresumed Codex's paused queue: the session restarted at \d\d:\d\d UTC, after its turn was interrupted at \d\d:\d\d UTC\t/);
    await Bun.sleep(TAKE_MS * 2 + 500);
    expect(await untaken()).toBeNull();
    expect(rpc.filter((m) => m === "thread/queue/start")).toHaveLength(1);
  });

  const races = [
    ["initialize", "the binding moves to another thread", ["initialize", "initialized"]],
    ["thread/resume", "the binding moves to another thread", ["initialize", "initialized", "thread/resume"]],
    ["initialize", "the thread's turn is interrupted again", ["initialize", "initialized"]],
    ["thread/resume", "the thread's turn is interrupted again", ["initialize", "initialized", "thread/resume"]],
    ["initialize", "the seat reads the wake", ["initialize", "initialized"]],
    ["thread/resume", "the seat reads the wake", ["initialize", "initialized", "thread/resume"]],
  ] as const;
  for (const [i, [stage, what, sent]] of races.entries())
    test.if(exactArgv)(`never starts the queue when ${what} while Kiwi waits on ${stage}`, async () => {
      const id = `01a1e000-0000-7000-8000-0000000000${20 + i * 2}`;
      const other = `01a1e000-0000-7000-8000-0000000000${21 + i * 2}`;
      thread(id, [
        { type: "task_started", at: Date.now() - 3_600_000 },
        { type: "turn_aborted", at: Date.now() - 3_590_000 },
      ]);
      thread(other, [{ type: "task_complete", at: Date.now() - 60_000 }]);
      const pane = window("race", tui(`resume ${id}`));
      bindAs({ harness: "codex", session: id, tmux: { socket: tmuxSock, pane } });
      const resumes = wakeRows().filter((r) => r.includes("resumed Codex")).length;
      hooks[stage] = async () => {
        if (what === "the binding moves to another thread") bindAs({ harness: "codex", session: other, tmux: { socket: tmuxSock, pane } });
        else if (what === "the seat reads the wake") await readAll();
        else
          thread(id, [
            { type: "task_started", at: Date.now() - 2_000 },
            { type: "turn_aborted", at: Date.now() },
          ]);
      };
      await wakeOf(`for a restarted session, while ${what} during ${stage}`);
      await until(`Kiwi reaching ${stage}`, () => rpc.includes(stage), TAKE_MS * 4);
      await Bun.sleep(TAKE_MS * 2 + 500);
      expect(rpc).toEqual([...sent]);
      expect(wakeRows().filter((r) => r.includes("resumed Codex")).length).toBe(resumes);
      if (what !== "the thread's turn is interrupted again") expect(await untaken()).toBeNull();
      await readAll();
    });

  for (const [i, [stage, sent]] of (
    [
      ["initialize", ["initialize", "initialized"]],
      ["thread/resume", ["initialize", "initialized", "thread/resume"]],
    ] as const
  ).entries())
    test.if(exactArgv)(`never starts the queue when the binding moves while the check after ${stage} looks up the unread wake`, async () => {
      const id = `01a1e000-0000-7000-8000-0000000000${40 + i * 2}`;
      const other = `01a1e000-0000-7000-8000-0000000000${41 + i * 2}`;
      thread(id, [
        { type: "task_started", at: Date.now() - 3_600_000 },
        { type: "turn_aborted", at: Date.now() - 3_590_000 },
      ]);
      thread(other, [{ type: "task_complete", at: Date.now() - 60_000 }]);
      const pane = window("guard", tui(`resume ${id}`));
      bindAs({ harness: "codex", session: id, tmux: { socket: tmuxSock, pane } });
      hooks[stage] = () => {
        afterUnread = () => bindAs({ harness: "codex", session: other, tmux: { socket: tmuxSock, pane } });
      };
      await wakeOf(`for a restarted session whose binding moves during the check after ${stage}`);
      await until(`Kiwi reaching ${stage}`, () => rpc.includes(stage), TAKE_MS * 4);
      await until("the binding move", () => afterUnread === null, TAKE_MS * 4);
      await Bun.sleep(TAKE_MS * 2 + 500);
      expect(rpc).toEqual([...sent]);
      expect(await untaken()).toBeNull();
      await readAll();
    });

  test.if(exactArgv)("stays paused when the turn was interrupted in the running session, and says it was paused by you", async () => {
    const pane = window("live", `${tui("resume 01a1e000-0000-7000-8000-00000000000e")} & sleep 2.5; ${tui("exec an-unrelated-task")} & wait`);
    await Bun.sleep(1_100);
    thread("01a1e000-0000-7000-8000-00000000000e", [
      { type: "task_started", at: Date.now() - 2_000 },
      { type: "turn_aborted", at: Date.now() },
    ]);
    bindAs({ harness: "codex", session: "01a1e000-0000-7000-8000-00000000000e", tmux: { socket: tmuxSock, pane } });
    await Bun.sleep(2_000);
    await wakeOf("for a session its person stopped, while a newer unrelated Codex runs in its window");
    await until("the paused alert", async () => (await untaken()) !== null, TAKE_MS * 4);
    expect((await untaken())?.why).toStartWith("paused by you: the turn was interrupted at ");
    await Bun.sleep(TAKE_MS * 2);
    expect(rpc).toEqual([]);
    await readAll();
  });

  for (const [what, command] of [
    ["another thread's session reused its window", tui(`resume ${OTHER}`)],
    ["another thread was resumed with this thread's id as its prompt", tui(`resume ${OTHER} ${REUSED}`)],
    ["a codex exec whose prompt holds resume and this thread's id started", tui(`exec resume ${REUSED}`)],
    ["a codex whose quoted prompt is resume and this thread's id started", `${join(tuiBin, "codex")} 'resume ${REUSED}'`],
    ["a codex resume with images listed before this thread's id started", tui(`resume -i shot.png ${REUSED}`)],
    ["a plain codex session, which names no thread, started in its window", tui("-a never")],
    ["an unrelated Codex child process started", `sh -c "${tui("exec an-unrelated-task")}"`],
  ] as const)
    test(`stays paused when ${what} after the abort, since that isn't this thread's session`, async () => {
      const id = REUSED;
      thread(id, [
        { type: "task_started", at: Date.now() - 3_600_000 },
        { type: "turn_aborted", at: Date.now() - 3_590_000 },
      ]);
      const pane = window("reused", command);
      bindAs({ harness: "codex", session: id, tmux: { socket: tmuxSock, pane } });
      await wakeOf(`for a paused thread whose window now runs something else: ${what}`);
      await until("the paused alert", async () => (await untaken()) !== null, TAKE_MS * 4);
      expect((await untaken())?.why).toContain(exactArgv ? "(no Codex in its tmux window was started as codex resume of this thread)" : NO_ARGV);
      await Bun.sleep(TAKE_MS * 2);
      expect(rpc).toEqual([]);
      await readAll();
    });

  test("stays paused when Kiwi can't tell whether the session restarted, and says why", async () => {
    thread("01a1e000-0000-7000-8000-00000000000f", [
      { type: "task_started", at: Date.now() - 3_600_000 },
      { type: "turn_aborted", at: Date.now() - 3_590_000 },
    ]);
    bindAs({ harness: "codex", session: "01a1e000-0000-7000-8000-00000000000f" });
    await wakeOf("for a session Kiwi has no window for");
    await until("the paused alert", async () => (await untaken()) !== null, TAKE_MS * 4);
    expect((await untaken())?.why).toMatch(
      /^paused: Codex holds thread 01a1e000-0000-7000-8000-00000000000f's queue since its turn was interrupted at \d\d:\d\d UTC, and Kiwi can't tell if the session restarted since \(Kiwi doesn't know which window runs this Codex session\); type in its window to continue$/,
    );
    await Bun.sleep(TAKE_MS * 2);
    expect(rpc).toEqual([]);
    await readAll();
  });
});
