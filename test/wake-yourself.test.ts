import { spawnOwned } from "./owned.ts";
import { kiwiCmd } from "./owner.ts";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { daemonListeners, daemonSock } from "../src/daemon.ts";
import { seatBudget } from "../src/hooks/answer.ts";
import { LISTENS_ON, LISTENS_ONCE } from "../src/hooks/reach.ts";
import { startRelay } from "../src/relay/bun.ts";

setDefaultTimeout(90_000);

const INSTALLED = join(homedir(), ".kiwi", "bin", "kiwi");
const KIWI = Bun.which("kiwi") ? "kiwi" : existsSync(INSTALLED) ? INSTALLED : [process.execPath, join(import.meta.dir, "..", "src", "cli", "main.ts")].map((s) => `'${s}'`).join(" ");
const seatJoins = (alias: string, me: string) => [`${KIWI} join`, `${KIWI} -c ${alias} --as ${me} join`];

const dataDir = mkdtempSync(join(tmpdir(), "kiwi-wy-relay-"));
const claudeDir = mkdtempSync(join(tmpdir(), "kiwi-wy-claude-"));
const made: string[] = [dataDir, claudeDir];
const shells: { kill: () => void }[] = [];
let server: ReturnType<typeof startRelay> | undefined;
let relay = "";

beforeAll(() => {
  server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir });
  relay = server.url.origin;
});
afterAll(() => {
  for (const s of shells) s.kill();
  server?.stop(true);
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

const scratch = (tag: string) => {
  const d = mkdtempSync(join(tmpdir(), `kiwi-wy-${tag}-`));
  made.push(d);
  return d;
};

const forgetAsks = (home: string) => {
  const dir = join(home, "hook-state");
  if (existsSync(dir)) for (const f of readdirSync(dir)) if (f.endsWith(".listener-asks")) rmSync(join(dir, f));
};

type Env = Record<string, string>;
type Ran = { code: number; out: string; err: string };

function baseEnv(home: string, env: Env): Env {
  return { ...process.env, KIWI_HOME: home, KIWI_RELAY: relay, CLAUDE_CONFIG_DIR: claudeDir, CLAUDE_PROJECT_DIR: "", KIWI_MODEL: "test-model", ...env };
}

function spawn(home: string, args: string[], env: Env = {}, cwd = home, stdin?: string, via: string[] = []) {
  return spawnOwned([...via, ...kiwiCmd(args)], {
    cwd,
    env: baseEnv(home, env),
    stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "pipe",
  });
}

function bothStreams(p: ReturnType<typeof spawn>): () => string {
  let text = "";
  const take = async (from: ReadableStream<Uint8Array>) => {
    for await (const chunk of from) text += new TextDecoder().decode(chunk);
  };
  void take(p.stdout);
  void take(p.stderr);
  return () => text;
}

async function run(home: string, args: string[], env: Env = {}, cwd = home, stdin?: string, via: string[] = []): Promise<Ran> {
  const p = spawn(home, args, env, cwd, stdin, via);
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: await p.exited, out, err };
}

function printed(p: ReturnType<typeof spawn>): () => string {
  let text = "";
  void (async () => {
    for await (const chunk of p.stdout) text += new TextDecoder().decode(chunk);
  })();
  return () => text;
}

async function ok(home: string, args: string[], env: Env = {}, cwd = home, via: string[] = []): Promise<string> {
  const r = await run(home, args, env, cwd, undefined, via);
  if (r.code !== 0) throw new Error(`kiwi ${args.join(" ")} exited ${r.code}: ${r.err}`);
  return r.out;
}

async function until(pred: () => boolean | Promise<boolean>, label: string, ms = 20_000) {
  const end = Date.now() + ms;
  while (!(await pred())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${label}`);
    await Bun.sleep(50);
  }
}

async function approve(owner: string, channel: string[] = []): Promise<void> {
  let listed = "";
  await until(async () => {
    listed = await ok(owner, [...channel, "--as", "human", "requests"]);
    return /\d{3}-\d{3}/.test(listed);
  }, "request listed with a code");
  await ok(owner, [...channel, "--as", "human", "approve", /(\d{3}-\d{3})/.exec(listed)![1]!, "--yes"]);
}

function created(out: string): string {
  return /join code: (\S+)/.exec(out)![1]!;
}

function youAre(out: string): string {
  return /You're "([^"]+)"/.exec(out)![1]!;
}

async function listenersOf(home: string, agent: string) {
  return (await daemonListeners(daemonSock(home)).catch(() => [])).filter((l) => l.kind === "listen" && l.agent === agent);
}

function daemonPid(home: string): number | null {
  const lock = join(home, "daemon.lock");
  const pid = existsSync(lock) ? Number(readFileSync(lock, "utf8").trim()) : 0;
  return pid > 0 ? pid : null;
}

const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

function fakeKimi(home: string, cwd: string, env: Env, name = "kimi") {
  const bin = join(scratch(`${name}-bin`), name);
  copyFileSync(Bun.which("bash") ?? "/bin/sh", bin);
  chmodSync(bin, 0o755);
  const io = scratch("kimi-io");
  const proc = spawnOwned([bin], { cwd, env: baseEnv(home, { TERM: "xterm-256color", NO_COLOR: "", ...env }), stdin: "pipe", stdout: "ignore", stderr: "ignore" });
  shells.push(proc);
  let n = 0;
  const line = (args: string[], tool: boolean, stdin: string | undefined, background: boolean) => {
    const id = String(++n);
    const input = join(io, `${id}.in`);
    writeFileSync(input, stdin ?? "");
    const cmd = `${tool ? "TERM=dumb NO_COLOR=1 " : ""}${kiwiCmd(args).map(q).join(" ")} < ${q(input)} > ${q(join(io, `${id}.out`))} 2> ${q(join(io, `${id}.err`))}`;
    proc.stdin.write(background ? `${cmd} &\n` : `${cmd}; echo $? > ${q(join(io, `${id}.tmp`))} && mv ${q(join(io, `${id}.tmp`))} ${q(join(io, `${id}.code`))}\n`);
    proc.stdin.flush();
    return id;
  };
  const read = (id: string, what: "out" | "err") => (existsSync(join(io, `${id}.${what}`)) ? readFileSync(join(io, `${id}.${what}`), "utf8") : "");
  const done = async (id: string): Promise<Ran> => {
    const code = join(io, `${id}.code`);
    await until(() => existsSync(code), `kimi command ${id}`, 60_000);
    return { code: Number(readFileSync(code, "utf8")), out: read(id, "out"), err: read(id, "err") };
  };
  return {
    pid: proc.pid,
    tool: (args: string[]) => done(line(args, true, undefined, false)),
    hook: (args: string[], stdin: string) => done(line(args, false, stdin, false)),
    background: (args: string[]) => {
      const id = line(args, true, undefined, true);
      return { out: () => read(id, "out"), err: () => read(id, "err") };
    },
  };
}

const KIMI_USER = `default_model = "kimi-code/k3"

[[hooks]]
event = "Notification"
command = "notify-send kimi"
`;

describe("Kimi Code keeps its own listener running", () => {
  test("join, run in the background, is the listener: it hands over the first message, Stop blocks with exit 2 until `kiwi join` runs again, and again once it has ended (#1539)", async () => {
    const owner = scratch("kimi-own");
    const code = created(await ok(owner, ["create", "kimi-wake", "--as", "boss"]));
    const h = scratch("kimi");
    const kimiDir = scratch("kimi-home");
    writeFileSync(join(kimiDir, "config.toml"), KIMI_USER);
    const kimi = fakeKimi(h, h, { KIWI_KIMI_DIR: kimiDir });

    const joined = kimi.background(["join", code, "--timeout", "40s"]);
    await until(() => joined.out().includes("If this command isn't running in the background, stop it and run it again with the Bash tool as a background task"), "the background hint");
    await approve(owner);
    await until(() => joined.out().includes("You're \""), "the brief");
    const me = youAre(joined.out());
    expect(joined.out()).toContain(`call the Bash tool with command \`${KIWI} join\`, run_in_background: true, disable_timeout: true`);
    await until(() => joined.out().includes("Listening now: this command ends when a message for you arrives. While it runs in the background, don't start another"), "join listening");
    expect(joined.err()).toContain(`installed Kimi Code hooks (${join(kimiDir, "config.toml")})`);
    const config = readFileSync(join(kimiDir, "config.toml"), "utf8");
    expect(config.startsWith(KIMI_USER)).toBe(true);
    const hooks = (Bun.TOML.parse(config) as { hooks: { event: string; command: string; timeout?: number }[] }).hooks;
    expect(hooks.map((x) => x.event)).toEqual(["Notification", "Stop"]);
    expect(hooks[1]!.command).toEndWith(" hook kimi-stop # kiwi");
    expect(hooks[1]!.timeout).toBe(30);

    const stopInput = JSON.stringify({ hook_event_name: "Stop", session_id: "session_kimi", cwd: h, stop_hook_active: false });
    await until(async () => (await listenersOf(h, me)).some((l) => l.pid === kimi.pid && l.harness === "kimi"), "join's listener held for this Kimi session");
    expect(await kimi.hook(["hook", "kimi-stop"], stopInput)).toEqual({ code: 0, out: "", err: "" });
    await ok(owner, ["send", "--to", me, "handed over by join"]);
    await until(() => joined.out().includes("handed over by join"), "join handing over the first message");
    await until(async () => (await listenersOf(h, me)).length === 0, "join gone");

    const deaf = await kimi.hook(["hook", "kimi-stop"], stopInput);
    expect(deaf.code).toBe(2);
    expect(deaf.out).toBe("");
    expect(deaf.err).toContain("no Kiwi listener of yours is running for kimi-wake");
    expect(
      seatJoins("kimi-wake", me)
        .map((c) => `call the Bash tool with command \`${c}\`, run_in_background: true, disable_timeout: true`)
        .some((line) => deaf.err.includes(line)),
    ).toBe(true);
    expect(deaf.err).not.toMatch(/ listen\b/);
    expect(deaf.err).toContain("If you are a subagent, ignore this and end your turn.");

    const listener = kimi.background(["join"]);
    await until(() => listener.err().includes(LISTENS_ONCE), "the listener saying that it listens");
    await until(async () => (await listenersOf(h, me)).some((l) => l.pid === kimi.pid && l.harness === "kimi"), "the listener held for this Kimi session");
    const armed = await kimi.hook(["hook", "kimi-stop"], stopInput);
    expect(armed).toEqual({ code: 0, out: "", err: "" });

    await ok(owner, ["send", "--to", me, "wakes the kimi listener"]);
    await until(() => listener.out().includes("wakes the kimi listener"), "listen --once handing over the message");
    await until(async () => (await listenersOf(h, me)).length === 0, "the listener gone");
    const rearm = await kimi.hook(["hook", "kimi-stop"], stopInput);
    expect(rearm.code).toBe(2);
    expect(rearm.err).toContain("no Kiwi listener of yours is running");
    expect(rearm.err).not.toContain("wakes the kimi listener");

    await ok(owner, ["send", "--to", me, "unread at stop"]);
    const unread = await kimi.hook(["hook", "kimi-stop"], stopInput);
    expect(unread.code).toBe(2);
    expect(unread.err).toContain("unread Kiwi Channels messages for you");
    expect(unread.err).toContain("unread at stop");
    expect(unread.err).toContain("no Kiwi listener of yours is running");
    expect(unread.out).toBe("");

    for (let i = 0; i < 8; i++) await ok(owner, ["send", "--to", me, `stop-backlog-${i} ${"s".repeat(1_400)}`]);
    const crowded = await kimi.hook(["hook", "kimi-stop"], stopInput);
    expect(crowded.code).toBe(2);
    expect(crowded.err.trimEnd().length).toBeLessThanOrEqual(seatBudget(1));
    expect(crowded.err).toContain("no Kiwi listener of yours is running");
    expect(crowded.err).toContain("more unread: they come next");

    expect((await kimi.tool(["hooks", "uninstall", "kimi"])).code).toBe(0);
    expect(readFileSync(join(kimiDir, "config.toml"), "utf8")).toBe(KIMI_USER);
  });
});

describe("ZCode keeps its own listener running", () => {
  test("join installs its Stop hook in config.json and stays as the listener; Stop blocks, Claude-shaped, once join has woken the agent, until `kiwi join` runs again (#1539)", async () => {
    const owner = scratch("zcode-own");
    const code = created(await ok(owner, ["create", "zcode-wake", "--as", "boss"]));
    const h = scratch("zcode");
    const zcodeDir = scratch("zcode-home");
    writeFileSync(join(zcodeDir, "config.json"), JSON.stringify({ model: "glm-5" }));
    const zcode = fakeKimi(h, h, { KIWI_ZCODE_DIR: zcodeDir, ZCODE_RUNTIME_ENV: "1" }, "zcode-cli");

    const joined = zcode.background(["join", code, "--timeout", "40s"]);
    await approve(owner);
    await until(() => joined.out().includes("You're \""), "the brief");
    const me = youAre(joined.out());
    expect(joined.out()).toContain(`call the Bash tool with command \`${KIWI} join\`, run_in_background: true, and no timeout`);
    await until(() => joined.err().includes(`installed ZCode hooks (${join(zcodeDir, "config.json")})`), "the hooks installed");
    const config = JSON.parse(readFileSync(join(zcodeDir, "config.json"), "utf8")) as { model: string; hooks: { enabled: boolean; events: { Stop: { hooks: { command: string }[] }[] } } };
    expect(config.model).toBe("glm-5");
    expect(config.hooks.enabled).toBe(true);
    const command = config.hooks.events.Stop.flatMap((g) => g.hooks.map((x) => x.command));
    expect(command).toHaveLength(1);
    expect(command[0]).toEndWith(" hook stop # kiwi");

    const otherCode = created(await ok(owner, ["create", "zcode-other", "--as", "boss"]));
    const joinedOther = zcode.background(["join", otherCode, "--timeout", "40s", "--also"]);
    await approve(owner, ["-c", "zcode-other"]);
    await until(() => joinedOther.out().includes("You're \""), "the other brief");
    const other = youAre(joinedOther.out());

    const stopInput = JSON.stringify({
      hookEventName: "Stop",
      sessionId: "sess_zcode",
      session_id: "sess_zcode",
      cwd: h,
      stopHookActive: false,
      stop_hook_active: false,
      responsePreview: "done",
      toolCallCount: 0,
    });
    const decision = (r: Ran) => JSON.parse(r.out) as { decision: string; reason: string };
    const held = async (agent: string) => (await listenersOf(h, agent)).some((l) => l.pid === zcode.pid && l.harness === "zcode");
    await until(async () => (await held(me)) && (await held(other)), "join holding a listener for each seat of this ZCode process");
    expect(await zcode.hook(["hook", "stop"], stopInput)).toEqual({ code: 0, out: "", err: "" });

    await ok(owner, ["-c", "zcode-wake", "send", "--to", me, "wakes the zcode listener"]);
    await until(() => joined.out().includes("wakes the zcode listener"), "join handing over the message");
    await until(async () => (await listenersOf(h, me)).length === 0, "join gone");
    const rearm = await zcode.hook(["hook", "stop"], stopInput);
    expect(rearm.code).toBe(0);
    expect(decision(rearm).decision).toBe("block");
    expect(decision(rearm).reason).toContain("no Kiwi listener of yours is running for zcode-wake");
    expect(decision(rearm).reason).toContain(`call the Bash tool with command \`${KIWI} -c zcode-wake --as ${me} join\`, run_in_background: true, and no timeout`);
    expect(decision(rearm).reason).not.toContain("running for zcode-other");

    await ok(owner, ["-c", "zcode-wake", "send", "--to", me, "unread at stop"]);
    const unread = await zcode.hook(["hook", "stop"], stopInput);
    expect(decision(unread).reason).toContain("unread Kiwi Channels messages for you");
    expect(decision(unread).reason).toContain("unread at stop");

    expect((await zcode.tool(["hooks", "uninstall", "zcode"])).code).toBe(0);
    expect(JSON.parse(readFileSync(join(zcodeDir, "config.json"), "utf8"))).toEqual({ model: "glm-5" });
  });
});

describe("A Kimi Code session Kimi's server hosts is woken through that server", () => {
  test("join records the busy session, its Stop hook keeps it current without asking for a listener, and a message posts the prompt to it", async () => {
    const owner = scratch("kimi-srv-own");
    const code = created(await ok(owner, ["create", "kimi-served", "--as", "boss"]));
    const h = scratch("kimi-srv");
    const kimiDir = scratch("kimi-srv-home");
    const posted: { path: string; auth: string | null; body: unknown }[] = [];
    const kimiServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        if (req.headers.get("authorization") !== "Bearer srv-token") return Response.json({ code: 40100, msg: "unauthorized" }, { status: 401 });
        if (req.method === "GET" && url.pathname === "/api/v1/sessions" && url.searchParams.get("busy") === "true") {
          const items = [
            { id: "session_joined", busy: true, metadata: { cwd: h } },
            { id: "session_elsewhere", busy: true, metadata: { cwd: kimiDir } },
          ];
          return Response.json({ code: 0, msg: "success", data: { items, has_more: false } });
        }
        posted.push({ path: url.pathname, auth: req.headers.get("authorization"), body: await req.json() });
        return Response.json({ code: 0, msg: "success", data: { status: "running" } });
      },
    });
    try {
      const kimi = fakeKimi(h, h, { KIMI_CODE_HOME: kimiDir });
      mkdirSync(join(kimiDir, "server", "instances"), { recursive: true });
      writeFileSync(
        join(kimiDir, "server", "instances", "01KIMI.json"),
        JSON.stringify({ server_id: "01KIMI", pid: kimi.pid, host: "127.0.0.1", port: kimiServer.port, started_at: 1, heartbeat_at: 1 }),
      );
      writeFileSync(join(kimiDir, "server.token"), "srv-token\n");

      const joining = kimi.tool(["join", code, "--timeout", "40s"]);
      await approve(owner);
      const joined = await joining;
      expect(joined.code).toBe(0);
      const me = youAre(joined.out);
      expect(joined.out).toContain("Kiwi wakes you in this session when a message for you arrives (Kimi's server). Don't keep a listener running.");
      expect(joined.out).not.toMatch(/ listen\b/);
      const seat = () =>
        Object.values((JSON.parse(readFileSync(join(h, "config.json"), "utf8")) as { bindings: Record<string, { as: string; harnessSession?: string }> }).bindings).find((b) => b.as === me);
      expect(seat()?.harnessSession).toBe("session_joined");

      const stop = await kimi.hook(["hook", "kimi-stop"], JSON.stringify({ hook_event_name: "Stop", session_id: "session_stopped", cwd: h, stop_hook_active: false }));
      expect(stop).toEqual({ code: 0, out: "", err: "" });
      expect(seat()?.harnessSession).toBe("session_stopped");

      await ok(owner, ["send", "--to", me, "the secret is in the attic"]);
      await until(() => posted.length === 1, "the prompt posted to Kimi's server");
      expect(posted[0]!.path).toBe("/api/v1/sessions/session_stopped/prompts");
      expect(posted[0]!.auth).toBe("Bearer srv-token");
      const text = (posted[0]!.body as { content: { type: string; text: string }[] }).content[0]!;
      expect(text.type).toBe("text");
      expect(text.text).toContain(`--as ${me} join`);
      expect(text.text).not.toContain("attic");
      await until(() => existsSync(join(h, "wake.log")) && readFileSync(join(h, "wake.log"), "utf8").includes(`\t${me}\tkimi-server\t1\tok`), "the wake log");
    } finally {
      kimiServer.stop(true);
    }
  });
});

describe("Grok keeps its own monitor running", () => {
  test("join keeps streaming as the monitor; its Stop hook blocks until a monitor runs this seat's join; SessionStart and prompt hooks, whose output Grok drops, don't use up messages (#1539)", async () => {
    const owner = scratch("grok-own");
    const code = created(await ok(owner, ["create", "grok-wake", "--as", "boss"]));
    const h = scratch("grok");
    const grokDir = scratch("grok-home");
    const G = { GROK_SESSION_ID: "g1", KIWI_GROK_DIR: grokDir };
    const joining = spawn(h, ["join", code, "--timeout", "40s"], G);
    shells.push(joining);
    const joined = printed(joining);
    await until(() => joined().includes("stop it and run it again with the monitor tool (persistent: true)"), "the monitor hint");
    await approve(owner);
    await until(() => joined().includes("You're \""), "the brief");
    const me = youAre(joined());
    expect(joined()).toMatch(/start the monitor tool with command `([^`]+)`, description "\1", persistent: true/);
    await until(
      () => joined().includes("Listening now: each message for you prints here as it arrives. If this command is your monitor, or your Shell command with notify_on_output, don't start another"),
      "join saying it listens",
    );
    await until(async () => (await listenersOf(h, me)).some((l) => l.session === "g1"), "join streaming for this Grok session");
    await ok(owner, ["send", "--to", me, "streamed by join"]);
    await until(() => joined().includes("streamed by join"), "join printing the message");
    const file = JSON.parse(readFileSync(join(grokDir, "hooks", "kiwi.json"), "utf8")) as { hooks: Record<string, { hooks: { command: string }[] }[]> };
    expect(Object.keys(file.hooks)).toEqual(["Stop"]);

    const stop = async (extra: Record<string, unknown>) => {
      forgetAsks(h);
      const r = await run(
        h,
        ["hook", "stop"],
        G,
        h,
        JSON.stringify({ hook_event_name: "Stop", hookEventName: "stop", session_id: "g1", cwd: h, stop_hook_active: false, reason: "end_turn", ...extra }),
      );
      expect(r.code).toBe(0);
      return r.out ? (JSON.parse(r.out) as { decision: string; reason: string }) : null;
    };
    const original = (command: string) => stop({ backgroundTasks: [{ id: "j1", type: "monitor", status: "running", command }] });
    expect(await original(`kiwi join ${code} --timeout 40s`)).toBeNull();
    expect(await original(`[monitor] /home/u/.kiwi/bin/kiwi join "${code}" --as="${me}"`)).toBeNull();
    expect(await original(`sh -c 'k=$(command -v kiwi || echo "$HOME/.kiwi/bin/kiwi"); exec "$k" "$@"' kiwi join ${code}`)).toBeNull();
    expect((await original("tail -f build.log"))?.decision).toBe("block");
    expect((await stop({ backgroundTasks: [{ id: "s1", type: "shell", status: "running", command: `kiwi join ${code}` }] }))?.decision).toBe("block");

    joining.kill();
    await joining.exited;
    await until(async () => (await listenersOf(h, me)).length === 0, "join gone");
    expect((await original(`kiwi join ${code}`))?.decision).toBe("block");
    expect((await original(`echo kiwi join ${code}; sleep 3600`))?.decision).toBe("block");
    const otherSession = spawn(h, ["-c", "grok-wake", "--as", me, "listen"], { CLAUDECODE: "", KIWI_GROK_DIR: grokDir });
    shells.push(otherSession);
    await until(async () => (await listenersOf(h, me)).length === 1, "a listener for this seat outside this Grok session");
    expect((await original(`kiwi join ${code}`))?.decision).toBe("block");
    otherSession.kill();
    await otherSession.exited;
    await until(async () => (await listenersOf(h, me)).length === 0, "that listener gone");

    await ok(owner, ["send", "--to", me, "kept for the stop hook"]);
    expect((await run(h, ["hook", "session-start"], G, h, JSON.stringify({ hook_event_name: "SessionStart", session_id: "g1", cwd: h }))).out).toBe("");
    expect((await run(h, ["hook", "prompt"], G, h, JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "g1", cwd: h }))).out).toBe("");
    expect(await stop({ reason: "shutdown", backgroundTasks: [] })).toBeNull();
    const handed = await stop({ backgroundTasks: [] });
    expect(handed?.decision).toBe("block");
    expect(handed?.reason).toContain("kept for the stop hook");
    expect(handed?.reason).toContain("no Kiwi listener of yours is running for grok-wake");

    const deaf = await stop({ backgroundTasks: [{ id: "t1", type: "shell", status: "running", command: "sleep 100" }] });
    expect(deaf?.decision).toBe("block");
    expect(deaf?.reason).toContain("no Kiwi listener of yours is running for grok-wake");
    const listen = /start the monitor tool with command `([^`]+)`/.exec(deaf!.reason)![1]!;
    expect(seatJoins("grok-wake", me)).toContain(listen);
    expect(await stop({ stop_hook_active: true, backgroundTasks: [] })).toBeNull();
    const activeLogged = readFileSync(join(h, "stop.log"), "utf8").trim().split("\n").at(-1)!;
    expect(activeLogged).toContain("grok-wake");
    expect(activeLogged).toContain(me);
    expect(activeLogged).toContain("grok: listener check skipped: stop_hook_active");
    const missing = await stop({});
    expect(missing?.decision).toBe("block");
    expect(missing?.reason).toContain("no Kiwi listener of yours is running for grok-wake");
    const missingLogged = readFileSync(join(h, "stop.log"), "utf8").trim().split("\n").at(-1)!;
    expect(missingLogged).toContain("grok-wake");
    expect(missingLogged).toContain(me);
    expect(missingLogged).toContain("grok: no backgroundTasks; no live listener");
    expect(await stop({ backgroundTasks: [{ id: "m1", type: "monitor", status: "running", description: listen }] })).toBeNull();
    const elsewhere = `${listen} -c other --as other`;
    expect((await stop({ backgroundTasks: [{ id: "m3", type: "monitor", status: "running", description: elsewhere }] }))?.decision).toBe("block");
    const logged = readFileSync(join(h, "stop.log"), "utf8").trim().split("\n").at(-1)!;
    expect(logged).toContain("grok-wake");
    expect(logged).toContain(`grok: no listener among 1 monitors\t${JSON.stringify(elsewhere)}`);
    expect(logged).toContain(JSON.stringify(listen));
    expect(await stop({ backgroundTasks: [{ id: "m6", type: "monitor", status: "running", description: `[monitor] ${listen}` }] })).toBeNull();
    expect(await stop({ backgroundTasks: [{ id: "m7", type: "monitor", status: "running", display_command: `[monitor] ${listen}` }] })).toBeNull();

    const monitor = spawn(h, ["join"], G);
    shells.push(monitor);
    await until(async () => (await listenersOf(h, me)).some((l) => l.session === "g1"), "the monitor's listener held for this Grok session");
    expect(await stop({})).toBeNull();
    expect((await stop({ backgroundTasks: [{ id: "m2", type: "monitor", status: "running", description: "tail -f build.log" }] }))?.decision).toBe("block");
    expect(
      (
        await stop({
          backgroundTasks: [
            { id: "s2", type: "shell", status: "running", command: listen },
            { id: "m4", type: "monitor", status: "running", description: "tail -f build.log" },
          ],
        })
      )?.decision,
    ).toBe("block");
    expect(await stop({ backgroundTasks: [{ id: "m5", type: "monitor", status: "running", description: listen }] })).toBeNull();
    monitor.kill();
    await monitor.exited;
    await until(async () => (await listenersOf(h, me)).length === 0, "the monitor's join gone");
    expect(await stop({ backgroundTasks: [{ id: "m8", type: "monitor", status: "running", description: listen.replace(/ join$/, " listen") }] })).toBeNull();
  });
});

describe("Grok on its background service, which has no monitor tool", () => {
  test("the Shell command Kiwi asks for wakes Grok once per message, and counts as the listener only while it runs in this session", async () => {
    const owner = scratch("grok-shell-own");
    const code = created(await ok(owner, ["create", "grok-shell", "--as", "boss"]));
    const h = scratch("grok-shell");
    const G = { GROK_SESSION_ID: "g1", KIWI_GROK_DIR: scratch("grok-shell-home") };
    const joining = spawn(h, ["join", code, "--timeout", "40s"], G);
    shells.push(joining);
    const file = bothStreams(joining);
    await until(() => file().includes("if you have none, with the Shell tool"), "the Shell hint");
    const notify = JSON.parse(/notify_on_output: (\{.*?"\})/.exec(file())![1]!) as { pattern: string; reason: string };
    expect(notify.reason.split(" ").length).toBeLessThanOrEqual(5);
    const matched = (output: string) => [...output.matchAll(new RegExp(notify.pattern, "gm"))].map((m) => m[0]);
    const wakes = () => matched(file());
    expect(wakes()).toEqual([]);

    await approve(owner);
    await until(() => file().includes("Listening now"), "join saying it listens");
    const me = youAre(file());
    expect(wakes().filter((w) => w.startsWith("joined "))).toHaveLength(1);
    await until(async () => (await listenersOf(h, me)).some((l) => l.session === "g1"), "join streaming for this Grok session");
    const before = wakes().length;
    await ok(owner, ["send", "--to", me, "first line\n#7 second line\njoined third line"]);
    await until(() => file().includes("third line"), "the whole message in the output file");
    const woke = wakes().slice(before);
    expect(woke).toHaveLength(1);
    expect(woke[0]).toContain("first line");
    expect(woke[0]).not.toContain("second line");

    const stop = async (task: Record<string, unknown>) => {
      forgetAsks(h);
      const r = await run(
        h,
        ["hook", "stop"],
        G,
        h,
        JSON.stringify({
          hook_event_name: "Stop",
          hookEventName: "stop",
          session_id: "g1",
          cwd: h,
          stopHookActive: false,
          stop_hook_active: false,
          reason: "end_turn",
          backgroundTasks: [{ id: "100001", type: "shell", status: "running", ...task }],
          sessionCrons: [],
        }),
      );
      expect(r.code).toBe(0);
      return r.out ? (JSON.parse(r.out) as { reason: string }).reason : null;
    };
    const asked = "no Kiwi listener of yours is running for grok-shell";
    expect(await stop({ description: "kiwi join" })).toBeNull();
    const reminder = await stop({ description: "Join the channel" });
    expect(reminder).toContain(asked);
    const told = /call the Shell tool instead with command `([^`]+)`, description "([^"]+)"/.exec(reminder!)!;
    expect(told[1]).toBe(told[2]!);
    expect(seatJoins("grok-shell", me)).toContain(told[1]!);
    expect(reminder).toContain("read the output file the wake names");
    expect(reminder).toContain("log -n 100` (it marks nothing read)");
    expect(reminder).toContain("ends by itself after 90 messages");
    expect(await stop({ description: told[2] })).toBeNull();
    expect(await stop({ description: told[2], status: "completed" })).toContain(asked);
    expect(await stop({ command: told[1] })).toContain(asked);

    process.kill(-joining.pid, "SIGKILL");
    await joining.exited;
    await until(async () => (await listenersOf(h, me)).length === 0, "the crashed join gone");
    expect(await stop({ description: told[2] })).toContain(asked);

    const again = spawn(h, ["join"], G);
    shells.push(again);
    const second = bothStreams(again);
    await until(() => second().includes(LISTENS_ON), "the new listener saying that it listens");
    await until(async () => (await listenersOf(h, me)).some((l) => l.session === "g1"), "the new listener held");
    expect(await stop({ description: told[2] })).toBeNull();
    expect(matched(second())).toEqual([]);
    await ok(owner, ["send", "--to", me, "after the restart"]);
    await until(() => second().includes("after the restart"), "the message in the new output file");
    expect(matched(second())).toHaveLength(1);

    process.kill(-again.pid, "SIGKILL");
    await again.exited;
    await until(async () => (await listenersOf(h, me)).length === 0, "the second listener gone");
    await ok(owner, ["send", "--to", me, "while nothing listened"]);
    const late = spawn(h, ["join"], G);
    shells.push(late);
    const third = bothStreams(late);
    await until(() => third().includes("while nothing listened"), "the waiting message");
    await ok(owner, ["send", "--to", me, "one more"]);
    await until(() => third().includes("one more"), "the next message");
    expect(third()).not.toContain("Nothing unread");
  });
});

describe("A listener whose daemon restarts", () => {
  for (const before of [0, 1])
    test(`says once that it listens, and shows every message once, with ${before} shown before the restart`, async () => {
      const owner = scratch("grok-again-own");
      const code = created(await ok(owner, ["create", "grok-again", "--as", "boss"]));
      const h = scratch("grok-again");
      const G = { GROK_SESSION_ID: "g1", KIWI_GROK_DIR: scratch("grok-again-home") };
      const joining = spawn(h, ["join", code, "--timeout", "40s"], G);
      shells.push(joining);
      const joined = bothStreams(joining);
      await approve(owner);
      await until(() => joined().includes("Listening now"), "join saying it listens");
      const me = youAre(joined());
      process.kill(-joining.pid, "SIGKILL");
      await joining.exited;
      await until(async () => (await listenersOf(h, me)).length === 0, "the first join gone");

      const listener = spawn(h, ["join"], G);
      shells.push(listener);
      const said = bothStreams(listener);
      const times = (text: string) => said().split(text).length - 1;
      await until(() => said().includes(LISTENS_ON), "the listener saying that it listens");
      if (before) {
        await ok(owner, ["send", "--to", me, "before the restart"]);
        await until(() => said().includes("before the restart"), "the message before the restart");
      }
      const daemon = daemonPid(h);
      if (daemon === null) throw new Error("no daemon to restart");
      process.kill(daemon, "SIGTERM");
      await until(() => daemonPid(h) !== daemon, "the daemon gone");
      await ok(h, ["--as", me, "log", "-n", "1"], G);
      await until(() => daemonPid(h) !== null, "another daemon running");
      await until(async () => (await listenersOf(h, me)).some((l) => l.session === "g1"), "the listener held again");
      await ok(owner, ["send", "--to", me, "after the restart"]);
      await until(() => said().includes("after the restart"), "the message after the restart");
      expect(times("before the restart")).toBe(before);
      expect(times("after the restart")).toBe(1);
      expect(times(LISTENS_ON)).toBe(1);
    });
});

describe("Grok wakes an agent at most 100 times for one command", () => {
  const TOTAL = 97;

  for (const first of ["the join that let it in", "a plain join"])
    test(`${first} ends by itself after 90 messages, the Stop hook asks for a new one, and nothing is lost or shown twice`, async () => {
      const owner = scratch("grok-full-own");
      const code = created(await ok(owner, ["create", "grok-full", "--as", "boss"]));
      const h = scratch("grok-full");
      const G = { GROK_SESSION_ID: "g1", KIWI_GROK_DIR: scratch("grok-full-home") };
      const joining = spawn(h, ["join", code, "--timeout", "40s"], G);
      shells.push(joining);
      const joined = bothStreams(joining);
      await approve(owner);
      await until(() => joined().includes("Listening now"), "join saying it listens");
      const me = youAre(joined());
      const listening = () => until(async () => (await listenersOf(h, me)).some((l) => l.session === "g1"), "a listener held");
      let listener = joining;
      let file = joined;
      if (first === "a plain join") {
        process.kill(-joining.pid, "SIGKILL");
        await joining.exited;
        await until(async () => (await listenersOf(h, me)).length === 0, "the first join gone");
        listener = spawn(h, ["join"], G);
        shells.push(listener);
        file = bothStreams(listener);
      }
      await listening();

      const numbers = Array.from({ length: TOTAL }, (_, i) => i + 1);
      const sendAll = async (some: number[]) => {
        for (let i = 0; i < some.length; i += 8) await Promise.all(some.slice(i, i + 8).map((n) => ok(owner, ["send", "--to", me, `busy-${n}.`])));
      };
      const seen = (text: string) => [...text.matchAll(/busy-(\d+)\./g)].map((m) => Number(m[1]));
      await sendAll(numbers.slice(0, 80));
      await until(() => seen(file()).length === 80, "80 messages");
      expect(file()).not.toContain("This listener ends here");
      await sendAll(numbers.slice(80));
      expect(await listener.exited).toBe(0);
      await until(() => file().includes("This listener ends here"), "the last line");
      await until(async () => (await listenersOf(h, me)).length === 0, "the full listener gone");
      expect(seen(file()).length).toBeGreaterThanOrEqual(90);
      const stop = await run(
        h,
        ["hook", "stop"],
        G,
        h,
        JSON.stringify({
          hook_event_name: "Stop",
          session_id: "g1",
          cwd: h,
          stop_hook_active: false,
          reason: "end_turn",
          backgroundTasks: [{ id: "100001", type: "shell", status: "completed", description: "kiwi join" }],
        }),
      );
      const handed = (JSON.parse(stop.out) as { reason: string }).reason;
      expect(handed).toContain("no Kiwi listener of yours is running for grok-full");

      const second = spawn(h, ["join"], G);
      shells.push(second);
      const rest = bothStreams(second);
      await listening();
      await ok(owner, ["send", "--to", me, "after the restart"]);
      await until(() => rest().includes("after the restart"), "the new listener hearing");
      expect(rest()).not.toContain("This listener ends here");
      expect([...seen(file()), ...seen(handed), ...seen(rest())].toSorted((a, b) => a - b)).toEqual(numbers);
    });
});

describe("A harness that can't start its listener still ends its turn", () => {
  const LAST = "you won't hear the channel by yourself from now on";

  test("Grok without the monitor tool is asked three times in a session, the last time saying what it means, and then only for unread messages", async () => {
    const owner = scratch("grok-cap-own");
    const code = created(await ok(owner, ["create", "grok-cap", "--as", "boss"]));
    const h = scratch("grok-cap");
    const joining = spawn(h, ["join", code, "--timeout", "40s"], { GROK_SESSION_ID: "g1", KIWI_GROK_DIR: scratch("grok-cap-home") });
    shells.push(joining);
    const joined = printed(joining);
    await approve(owner);
    await until(() => joined().includes("You're \""), "the brief");
    const me = youAre(joined());
    const stop = async (session: string, type: string, command = `${KIWI} join`) => {
      const r = await run(
        h,
        ["hook", "stop"],
        { GROK_SESSION_ID: session, KIWI_GROK_DIR: h },
        h,
        JSON.stringify({ hook_event_name: "Stop", session_id: session, cwd: h, stop_hook_active: false, reason: "end_turn", backgroundTasks: [{ id: "t", type, status: "running", command }] }),
      );
      expect(r.code).toBe(0);
      return r.out ? (JSON.parse(r.out) as { reason: string }).reason : null;
    };
    const asks = async (session: string, type = "shell") => {
      const said = await stop(session, type);
      return said === null ? "ends" : said.includes(LAST) ? "last" : said.includes("no Kiwi listener of yours is running for grok-cap") ? "asked" : said;
    };

    const first = [];
    for (let i = 0; i < 5; i++) first.push(await asks("g1"));
    expect(first).toEqual(["asked", "asked", "last", "ends", "ends"]);
    expect(readFileSync(join(h, "stop.log"), "utf8")).toContain(`grok-cap\t${me}\tgrok: asked 3 times for a listener and none came: the turn may end`);

    await ok(owner, ["send", "--to", me, "still handed over"]);
    await until(() => joined().includes("still handed over"), "the running join printing it");
    joining.kill();
    await joining.exited;
    await until(async () => (await listenersOf(h, me)).length === 0, "join gone");
    await ok(owner, ["send", "--to", me, "unread at stop"]);
    const unread = await stop("g1", "shell");
    expect(unread).toContain("unread at stop");
    expect(unread).not.toContain("no Kiwi listener of yours is running");

    expect(await asks("g1", "monitor")).toBe("ends");
    expect([await asks("g1"), await asks("g1"), await asks("g1"), await asks("g1")]).toEqual(["asked", "asked", "last", "ends"]);

    const rejoining = spawn(h, ["join", code, "--as", me], { GROK_SESSION_ID: "g2", KIWI_GROK_DIR: h });
    shells.push(rejoining);
    await until(async () => (await listenersOf(h, me)).some((l) => l.session === "g2"), "a new Grok session taking the seat");
    rejoining.kill();
    await rejoining.exited;
    expect(await asks("g2")).toBe("asked");
  });

  test("Cursor is asked three times too, a listener that shows up starts the count over, and an ask that can't be counted isn't made", async () => {
    const owner = scratch("cursor-cap-own");
    const code = created(await ok(owner, ["create", "cursor-cap", "--as", "boss"]));
    const h = scratch("cursor-cap");
    const C = { CURSOR_AGENT: "1", CURSOR_CONVERSATION_ID: "chat-1", KIWI_CURSOR_DIR: scratch("cursor-cap-home") };
    const joining = spawn(h, ["join", code, "--timeout", "40s"], C);
    shells.push(joining);
    const joined = printed(joining);
    await approve(owner);
    await until(() => joined().includes("You're \""), "the brief");
    const me = youAre(joined());
    const listens = async () => (await listenersOf(h, me)).some((l) => l.session === "chat-1");
    await until(listens, "join listening for this chat");
    joining.kill();
    await joining.exited;
    await until(async () => !(await listens()), "join gone");
    const asks = async () => {
      const r = await run(
        h,
        ["hook", "stop"],
        {},
        h,
        JSON.stringify({ conversation_id: "chat-1", hook_event_name: "stop", cursor_version: "2026.10.18", workspace_roots: [h], status: "completed", loop_count: 0 }),
      );
      expect(r.code).toBe(0);
      return !r.out ? "ends" : r.out.includes(LAST) ? "last" : r.out.includes("no Kiwi listener of yours is running for cursor-cap") ? "asked" : r.out;
    };

    expect([await asks(), await asks(), await asks(), await asks()]).toEqual(["asked", "asked", "last", "ends"]);

    const oneShot = spawn(h, ["join"], C);
    shells.push(oneShot);
    const handed = printed(oneShot);
    await until(listens, "the one-shot listener held for this chat");
    await ok(owner, ["send", "--to", me, "one for the chat"]);
    expect(await oneShot.exited).toBe(0);
    expect(handed()).toContain("one for the chat");
    await until(async () => !(await listens()), "the one-shot listener gone");
    expect([await asks(), await asks(), await asks(), await asks()]).toEqual(["asked", "asked", "last", "ends"]);

    const listener = spawn(h, ["join"], C);
    shells.push(listener);
    await until(listens, "the listener held for this chat");
    expect(await asks()).toBe("ends");
    listener.kill();
    await listener.exited;
    await until(async () => !(await listens()), "the listener gone");
    expect(await asks()).toBe("asked");

    const marks = readdirSync(join(h, "hook-state")).filter((f) => f.endsWith(".listener-asks"));
    expect(marks).toHaveLength(1);
    const mark = join(h, "hook-state", marks[0] ?? "");
    writeFileSync(mark, "many");
    expect(await asks()).toBe("ends");
    expect(readFileSync(mark, "utf8")).toBe("many");
    rmSync(mark);
    mkdirSync(mark);
    expect([await asks(), await asks()]).toEqual(["ends", "ends"]);
    rmSync(mark, { recursive: true });
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      writeFileSync(mark, "3");
      chmodSync(mark, 0o200);
      expect([await asks(), await asks()]).toEqual(["ends", "ends"]);
      chmodSync(mark, 0o600);
      expect(readFileSync(mark, "utf8")).toBe("3");
      rmSync(mark);
    }
    expect(await asks()).toBe("asked");

    rmSync(join(h, "hook-state"), { recursive: true, force: true });
    writeFileSync(join(h, "hook-state"), "not a folder");
    expect(await asks()).toBe("ends");
    expect(readFileSync(join(h, "stop.log"), "utf8")).toContain("cursor: couldn't count the asks for a listener: the turn may end");
  });
});

describe("Cursor keeps its own listener running", () => {
  test("join stays as the listener until the first message; then its stop hook asks for `kiwi join` in the background until one of this chat runs (#1539)", async () => {
    const owner = scratch("cursor-own");
    const code = created(await ok(owner, ["create", "cursor-wake", "--as", "boss"]));
    const h = scratch("cursor");
    const C = { CURSOR_AGENT: "1", CURSOR_CONVERSATION_ID: "chat-1", KIWI_CURSOR_DIR: scratch("cursor-home") };
    const joining = spawn(h, ["join", code, "--timeout", "40s"], C);
    shells.push(joining);
    const joined = printed(joining);
    await approve(owner);
    await until(() => joined().includes("You're \""), "the brief");
    const me = youAre(joined());
    expect(joined()).toContain(`run \`${KIWI} join\` with the Shell tool as a background command (is_background: true)`);
    await until(async () => (await listenersOf(h, me)).some((l) => l.session === "chat-1" && l.harness === "cursor"), "join listening for this Cursor chat");
    await ok(owner, ["send", "--to", me, "handed over by join"]);
    expect(await joining.exited).toBe(0);
    await until(() => joined().includes("handed over by join"), "join printing the message");
    await until(async () => (await listenersOf(h, me)).length === 0, "join gone");

    const stop = async (extra: Record<string, unknown> = {}) => {
      const r = await run(
        h,
        ["hook", "stop"],
        {},
        h,
        JSON.stringify({ conversation_id: "chat-1", generation_id: "g", hook_event_name: "stop", cursor_version: "2026.10.18", workspace_roots: [h], status: "completed", loop_count: 0, ...extra }),
      );
      expect(r.code).toBe(0);
      return r.out ? (JSON.parse(r.out) as { followup_message: string }).followup_message : null;
    };

    const deaf = await stop();
    expect(deaf).toContain("no Kiwi listener of yours is running for cursor-wake");
    expect(deaf).toContain("is_background: true");
    expect(await stop({ status: "aborted" })).toBeNull();

    const listener = spawn(h, ["join"], C);
    shells.push(listener);
    await until(async () => (await listenersOf(h, me)).some((l) => l.session === "chat-1" && l.harness === "cursor"), "the listener held for this Cursor chat");
    expect(await stop()).toBeNull();
    expect(await stop({ conversation_id: "chat-2" })).toBeNull();

    await ok(owner, ["send", "--to", me, "wakes the cursor listener"]);
    expect(await new Response(listener.stdout).text()).toContain("wakes the cursor listener");
    expect(await listener.exited).toBe(0);
    await until(async () => (await listenersOf(h, me)).length === 0, "the listener gone");
    const rearm = await stop();
    expect(rearm).toContain("no Kiwi listener of yours is running");
    expect(rearm).not.toContain("wakes the cursor listener");

    await ok(owner, ["send", "--to", me, "unread at stop"]);
    const unread = await stop();
    expect(unread).toContain("Unread Kiwi messages (cursor-wake).");
    expect(unread).toContain("no Kiwi listener of yours is running");

    const resuming = spawn(h, ["join", code], C);
    shells.push(resuming);
    const resumed = printed(resuming);
    expect(await resuming.exited).toBe(0);
    await until(() => resumed().includes("unread at stop"), "the resumed join handing over what was unread");
    expect(resumed()).toContain("this key is already a member: resumed, nothing new was granted.");
    expect(resumed()).toContain("Listening now: this command ends when a message for you arrives.");
  });
});

describe("Antigravity CLI keeps its own listener running outside tmux, and binds its pane inside tmux", () => {
  test("outside tmux, join stays as the listener, kiwi wake reports it while armed, and Stop continues until `kiwi join` runs again; inside tmux, join records the pane and exits", async () => {
    const owner = scratch("agy-own");
    const code = created(await ok(owner, ["create", "agy-wake", "--as", "boss"]));
    const bin = scratch("agy-bin");
    symlinkSync(process.execPath, join(bin, "agy"));
    const cli = join(bin, "agy-cli.ts");
    writeFileSync(
      cli,
      "const child = Bun.spawn(process.argv.slice(2), { stdout: 'inherit', stderr: 'inherit' });\nfor (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => child.kill());\nprocess.exit(await child.exited);\n",
    );
    const via = [join(bin, "agy"), cli];
    const h = scratch("agy");
    const agyDir = scratch("agy-home");
    const A = { ANTIGRAVITY_AGENT: "1", ANTIGRAVITY_CONVERSATION_ID: "conv-agy-1", KIWI_AGY_DIR: agyDir, CLAUDECODE: "" };
    const joining = spawn(h, ["join", code, "--timeout", "40s"], A, h, undefined, via);
    shells.push(joining);
    const joined = printed(joining);
    await until(() => joined().includes("run_command tool as a background task (WaitMsBeforeAsync: 500, IsDaemon false)"), "the background hint");
    await approve(owner);
    await until(() => joined().includes("You're \""), "the brief");
    const me = youAre(joined());
    expect(joined()).toContain(`call the run_command tool with CommandLine \`${KIWI} join\`, WaitMsBeforeAsync: 500, and leave IsDaemon false.`);
    await until(() => joined().includes("Listening now: this command ends when a message for you arrives."), "join listening");
    await until(async () => (await listenersOf(h, me)).some((l) => l.session === "conv-agy-1" && l.harness === "agy"), "join listening for this agy conversation");
    expect(await ok(h, ["wake"], A, h, via)).toContain("wakes via its background listener");

    await ok(owner, ["send", "--to", me, "handed over by agy join"]);
    expect(await joining.exited).toBe(0);
    await until(() => joined().includes("handed over by agy join"), "join printing the message");
    await until(async () => (await listenersOf(h, me)).length === 0, "join gone");
    expect(await ok(h, ["wake"], A, h, via)).toContain("its background listener isn't running");

    const stop = async (extra: Record<string, unknown> = {}, extraEnv: Env = {}) => {
      const r = await run(
        h,
        ["--harness", "agy", "hook", "stop"],
        { ANTIGRAVITY_CONVERSATION_ID: "conv-agy-1", CLAUDECODE: "", ...extraEnv },
        h,
        JSON.stringify({ conversationId: "conv-agy-1", workspacePaths: [h], cwd: h, modelName: "test-model", executionNum: 0, terminationReason: "NO_TOOL_CALL", fullyIdle: true, ...extra }),
      );
      expect(r.code).toBe(0);
      return r.out ? (JSON.parse(r.out) as { decision: string; reason: string }) : null;
    };

    const deaf = await stop();
    expect(deaf?.decision).toBe("continue");
    expect(deaf?.reason).toContain("no Kiwi listener of yours is running for agy-wake");
    expect(deaf?.reason).toContain("WaitMsBeforeAsync: 500");
    expect(await stop({ continuationActive: true })).toBeNull();

    const listener = spawn(h, ["join"], A, h, undefined, via);
    shells.push(listener);
    await until(async () => (await listenersOf(h, me)).some((l) => l.session === "conv-agy-1" && l.harness === "agy"), "the listener held for this agy conversation");
    expect(await stop()).toBeNull();

    await ok(owner, ["send", "--to", me, "wakes the agy listener"]);
    expect(await new Response(listener.stdout).text()).toContain("wakes the agy listener");
    expect(await new Response(listener.stderr).text()).toContain(LISTENS_ONCE);
    expect(await listener.exited).toBe(0);
    await until(async () => (await listenersOf(h, me)).length === 0, "the listener gone");
    expect((await stop())?.decision).toBe("continue");

    const tmuxHome = scratch("agy-tmux");
    const tmux = join(bin, "tmux");
    const said = Object.entries({ pane_pid: process.pid, start_time: 1_700_000_000, pane_id: "%12", session_name: "work", window_index: 0, pane_index: 1 }).map(
      ([name, value]) => `-e 's/#{${name}}/${value}/g'`,
    );
    writeFileSync(tmux, ["#!/bin/sh", '[ "$7" = %12 ] || exit 1', `printf '%s\\n' "$8" | sed ${said.join(" ")}`, ""].join("\n"), { mode: 0o755 });
    const T = {
      KIWI_TMUX: tmux,
      ANTIGRAVITY_AGENT: "1",
      ANTIGRAVITY_CONVERSATION_ID: "conv-agy-tmux",
      KIWI_AGY_DIR: scratch("agy-tmux-hooks"),
      CLAUDECODE: "",
      TMUX: "/tmp/tmux-501/default,1,0",
      TMUX_PANE: "%12",
    };
    const tmuxJoining = run(tmuxHome, ["join", code, "--timeout", "40s"], T, tmuxHome, undefined, via);
    await approve(owner);
    const tmuxJoined = await tmuxJoining;
    expect(tmuxJoined.code).toBe(0);
    expect(tmuxJoined.out).toContain("typing into its tmux pane");
    expect(tmuxJoined.out).toContain("Don't keep a listener running.");
    const saved = JSON.parse(readFileSync(join(tmuxHome, "config.json"), "utf8")) as {
      bindings: Record<string, { tmux?: { socket: string; pane: string; where: { server: string; address: string } } }>;
    };
    expect(Object.values(saved.bindings)[0]?.tmux).toEqual({ socket: "/tmp/tmux-501/default", pane: "%12", where: { server: "1700000000", address: "work:0.1" } });
    expect(await ok(tmuxHome, ["wake"], T, tmuxHome, via)).toContain("wakes via typing into its tmux pane");
  });
});

describe("Grok Bot on a VM whose shell has Cursor's variables", () => {
  test("its seat is Grok Bot's, and a Cursor-shaped stop hook acts as Grok Bot: unread messages handed over, no listener asked for", async () => {
    const owner = scratch("gb-own");
    const code = created(await ok(owner, ["create", "gb-cursor", "--as", "boss"]));
    const h = scratch("gb");
    const B = { CURSOR_AGENT: "1", CURSOR_CONVERSATION_ID: "chat-gb", KIWI_HARNESS: "grok-bot", KIWI_MODEL: "grok-bot", KIWI_CURSOR_DIR: scratch("gb-cursor") };
    const joining = run(h, ["join", code, "--timeout", "40s"], B);
    await approve(owner);
    const joined = await joining;
    expect(joined.code).toBe(0);
    const me = youAre(joined.out);
    const config = JSON.parse(readFileSync(join(h, "config.json"), "utf8")) as { bindings: Record<string, { harness?: string } | { harness?: string }[]> };
    expect(
      Object.values(config.bindings)
        .flat()
        .map((b) => b.harness),
    ).toEqual(["grok-bot"]);
    expect((await ok(h, ["wake"], B)).includes("Cursor starts a turn only when")).toBe(false);

    await ok(owner, ["send", "--to", me, "for the grok bot"]);
    const r = await run(
      h,
      ["hook", "stop"],
      { KIWI_HARNESS: "grok-bot" },
      h,
      JSON.stringify({ conversation_id: "chat-gb", generation_id: "g", hook_event_name: "stop", cursor_version: "2026.10.18", workspace_roots: [h], status: "completed", loop_count: 0 }),
    );
    expect(r.code).toBe(0);
    const follow = (JSON.parse(r.out) as { followup_message: string }).followup_message;
    expect(follow).toContain("Unread Kiwi messages (gb-cursor).");
    expect(follow).not.toContain("no Kiwi listener of yours is running");
  });
});
