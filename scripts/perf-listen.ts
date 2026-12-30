import { mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AgentSession, runAgent } from "../src/agent.ts";
import { loadConfig } from "../src/config.ts";
import { daemonListeners, daemonListening, daemonSock, stopDaemon } from "../src/daemon.ts";
import { startRelay } from "../src/relay/bun.ts";
import { WS_PROTOCOL } from "@kiwi/core/protocol.ts";
import { SOURCE_HOOKS_ENV } from "../src/hooks/source-hooks.ts";
import { noteText, patiently, say, TEXTS } from "./perf-seed.ts";
import { ownHome } from "../test/kiwi-home.ts";

if (process.argv.includes("--help")) {
  console.log(`One Claude seat's \`kiwi hook listen\` start, measured on a scratch relay and channel.
Seeds PERF_MESSAGES messages (4000) and PERF_TASKS tasks (600) with PERF_TASK_NOTES notes each (7), then starts the listener PERF_RUNS times (5).
Each run reports the listener's user+system CPU and wall time from launch until its live socket reaches the relay (armed).
Exits 1 when the median start is over 2 CPU s.
PERF_KIWI is the kiwi binary to measure (a compiled build); without it the listener runs from source.
PERF_HOLD_AT_S=10,30 keeps each listener running and reads its CPU at those ages too.
PERF_HOOK_TURNS=N then runs N agent turns (the owner posts, then kiwi hook prompt and kiwi hook stop) with PERF_KIWI and with PERF_KIWI_BEFORE, alternating, and reports each build's median CPU per hook.
PERF_CHILD_PROFILE=dir profiles every kiwi process the bench starts, the daemon included, into dir.
PERF_PROFILE=dir runs one more start under Bun's CPU profiler and writes the profile there.
PERF_IDLE_S=N then samples the agent's daemon for N idle seconds after a warm-up.
PERF_IDLE_EVERY_S=N has the owner post a message every N seconds during that window.
PERF_CLAUDE_FROM=~/.claude links that folder's projects and sessions (read only) into the scratch Claude folder and runs the seat as the Claude session this runs in, as a live seat does.

  bun scripts/perf-listen.ts [--json out.json]`);
  process.exit(0);
}

const MESSAGES = Number(process.env.PERF_MESSAGES ?? 4000);
const TASKS = Number(process.env.PERF_TASKS ?? 600);
const TASK_NOTES = Number(process.env.PERF_TASK_NOTES ?? 7);
const RUNS = Number(process.env.PERF_RUNS ?? 5);
const IDLE_S = Number(process.env.PERF_IDLE_S ?? 0);
const PROFILE = process.env.PERF_PROFILE;
const BIN = process.env.PERF_KIWI;
const BEFORE = process.env.PERF_KIWI_BEFORE;
const TURNS = Number(process.env.PERF_HOOK_TURNS ?? 0);
const jsonAt = process.argv.indexOf("--json");
const OUT = jsonAt > 0 ? process.argv[jsonAt + 1] : undefined;
const ROOT = resolve(import.meta.dir, "..");
const TICK_S = 0.01;
const START_LIMIT_CPU_S = 2;

const log = (...xs: unknown[]) => console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...xs);
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)]! : 0;
};
const r2 = (n: number) => Math.round(n * 100) / 100;

function cpuSeconds(pid: number): number | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return (Number(fields[11]) + Number(fields[12])) * TICK_S;
  } catch {
    return null;
  }
}

function ownsPort(pid: number, port: number): boolean {
  const hex = port.toString(16).toUpperCase().padStart(4, "0");
  const inodes = new Set<string>();
  for (const file of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    for (const line of readFileSync(file, "utf8").split("\n").slice(1)) {
      const cols = line.trim().split(/\s+/);
      if (cols[1]?.endsWith(`:${hex}`) && cols[9]) inodes.add(cols[9]);
    }
  }
  try {
    return readdirSync(`/proc/${pid}/fd`).some((fd) => {
      try {
        return inodes.has(/^socket:\[(\d+)\]$/.exec(readlinkSync(`/proc/${pid}/fd/${fd}`))?.[1] ?? "");
      } catch {
        // The fd closed between the listing and the read: it isn't the socket.
        return false;
      }
    });
  } catch {
    // The process is gone, so it owns no socket.
    return false;
  }
}

function childCpuSeconds(pid: number): number {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return (Number(fields[13]) + Number(fields[14])) * TICK_S;
  } catch {
    return 0;
  }
}

type Frame = string | Uint8Array<ArrayBuffer>;
const owned = (d: string | Buffer | ArrayBuffer): Frame => (typeof d === "string" ? d : new Uint8Array(d));

function socketCounter(target: string) {
  const stats = { http: 0, opened: [] as number[] };
  const pipes = new WeakMap<object, { upstream: WebSocket; queued: Frame[] }>();
  const server = Bun.serve<{ path: string; protocols: string[]; port: number }>({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 0,
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (req.headers.get("upgrade") === "websocket") {
        const protocols = (req.headers.get("sec-websocket-protocol") ?? "")
          .split(",")
          .map((p) => p.trim())
          .filter(Boolean);
        const headers = protocols.includes(WS_PROTOCOL) ? { "sec-websocket-protocol": WS_PROTOCOL } : undefined;
        const port = srv.requestIP(req)?.port ?? 0;
        if (srv.upgrade(req, { data: { path: url.pathname + url.search, protocols, port }, headers })) return undefined;
      }
      stats.http++;
      const body = req.method === "GET" || req.method === "HEAD" ? undefined : new Uint8Array(await req.arrayBuffer());
      const res = await fetch(target + url.pathname + url.search, { method: req.method, headers: req.headers, body });
      const out = new Uint8Array(await res.arrayBuffer());
      const headers = new Headers(res.headers);
      headers.delete("content-encoding");
      headers.delete("content-length");
      return new Response(res.status === 204 || res.status === 304 ? null : out, { status: res.status, headers });
    },
    websocket: {
      open(ws) {
        const upstream = new WebSocket(target.replace(/^http/, "ws") + ws.data.path, ws.data.protocols);
        const pipe = { upstream, queued: [] as Frame[] };
        pipes.set(ws, pipe);
        upstream.binaryType = "arraybuffer";
        upstream.onopen = () => {
          for (const m of pipe.queued) upstream.send(m);
          pipe.queued = [];
          stats.opened.push(ws.data.port);
        };
        upstream.onmessage = (ev: MessageEvent<string | ArrayBuffer>) => void ws.send(owned(ev.data));
        upstream.onclose = (ev) => {
          try {
            ws.close(ev.code === 1005 || ev.code === 1006 ? 1000 : ev.code, ev.reason);
          } catch {
            // The client already hung up: nothing to pass the close on to.
          }
        };
      },
      message(ws, data) {
        const pipe = pipes.get(ws);
        if (!pipe) return;
        if (pipe.upstream.readyState === WebSocket.OPEN) pipe.upstream.send(owned(data));
        else pipe.queued.push(owned(data));
      },
      close(ws, code, reason) {
        try {
          pipes.get(ws)?.upstream.close(code === 1005 || code === 1006 ? 1000 : code, reason);
        } catch {
          // The upstream is already closed: nothing to pass the close on to.
        }
      },
    },
  });
  return { url: server.url.origin, stats, stop: () => server.stop(true) };
}

const data = mkdtempSync(join(tmpdir(), "kiwi-perf-listen-"));
const owner = join(data, "owner");
const agent = join(data, "agent");
const claudeDir = join(data, "claude");
for (const dir of [owner, agent, claudeDir]) mkdirSync(dir, { recursive: true });
const CLAUDE_FROM = process.env.PERF_CLAUDE_FROM;
if (CLAUDE_FROM) {
  symlinkSync(join(CLAUDE_FROM, "projects"), join(claudeDir, "projects"));
  symlinkSync(join(CLAUDE_FROM, "sessions"), join(claudeDir, "sessions"));
}
const realClaude = (key: string) => {
  const v = process.env[key];
  if (!v) throw new Error(`PERF_CLAUDE_FROM needs ${key} from the Claude session this runs in`);
  return v;
};
const claudeEnv: Record<string, string> = CLAUDE_FROM
  ? {
      CLAUDECODE: "1",
      CLAUDE_CODE_SESSION_ID: realClaude("CLAUDE_CODE_SESSION_ID"),
      CLAUDE_PID: realClaude("CLAUDE_PID"),
      AI_AGENT: realClaude("AI_AGENT"),
      CLAUDE_CODE_EXECPATH: realClaude("CLAUDE_CODE_EXECPATH"),
    }
  : { CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "perf-listen", CLAUDE_PID: String(process.pid), AI_AGENT: "claude-code_2-1-296_agent" };
const SESSION = claudeEnv.CLAUDE_CODE_SESSION_ID!;
const input = JSON.stringify({ session_id: SESSION, cwd: agent });

const server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir: join(data, "relay"), devNoRateLimits: true });
const proxy = socketCounter(server.url.origin);
const relay = proxy.url;

const OWNER_VERBS = new Set(["create", "requests", "approve"]);
const verbOf = (args: string[]) => args.find((a, i) => !a.startsWith("-") && !(i > 0 && args[i - 1] === "--as"));
const cmd = (args: string[], profileDir?: string) => {
  const verb = verbOf(args);
  if (verb && OWNER_VERBS.has(verb)) return [process.execPath, join(ROOT, "test/owner-cli.ts"), ...args];
  return BIN ? [BIN, ...args] : [process.execPath, ...(profileDir ? ["--cpu-prof", "--cpu-prof-dir", profileDir] : []), join(ROOT, "src/cli/main.ts"), ...args];
};

function spawnKiwi(home: string, args: string[], extra: Record<string, string> = {}, stdin?: string, profileDir?: string) {
  return Bun.spawn(cmd(args, profileDir), {
    cwd: home,
    env: ownHome({
      ...process.env,
      KIWI_HOME: home,
      KIWI_RELAY: relay,
      CLAUDE_CONFIG_DIR: claudeDir,
      CLAUDE_PROJECT_DIR: "",
      KIWI_MODEL: "test-model",
      KIWI_JOIN_POLL_MS: "100",
      [SOURCE_HOOKS_ENV]: "1",
      ...(profileDir && BIN ? { BUN_OPTIONS: `--cpu-prof --cpu-prof-dir ${profileDir}` } : {}),
      ...(process.env.PERF_CHILD_PROFILE ? { BUN_OPTIONS: `--cpu-prof --cpu-prof-dir ${process.env.PERF_CHILD_PROFILE}` } : {}),
      ...extra,
    }),
    stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "pipe",
  });
}

async function ok(home: string, args: string[], extra: Record<string, string> = {}, stdin?: string): Promise<string> {
  const child = spawnKiwi(home, args, extra, stdin);
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  const code = await child.exited;
  if (code !== 0 && code !== 2) throw new Error(`kiwi ${args.join(" ")} exited ${code}: ${err}`);
  return out + err;
}

async function until(pred: () => Promise<boolean>, label: string, ms = 60_000) {
  const end = Date.now() + ms;
  while (!(await pred())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${label}`);
    await Bun.sleep(50);
  }
}

async function cleanup() {
  if (!process.env.PERF_KEEP) await stopDaemon(daemonSock(agent)).catch(() => {});
  await stopDaemon(daemonSock(owner)).catch(() => {});
  proxy.stop();
  await server.stop(true);
  if (process.env.PERF_KEEP) log(`kept ${data}`);
  else rmSync(data, { recursive: true, force: true });
}

let me = "";
let boss: AgentSession | null = null;
const IDLE_EVERY_S = Number(process.env.PERF_IDLE_EVERY_S ?? 0);
const hookHeld = () =>
  daemonListeners(daemonSock(agent))
    .then((ls) => ls.some((l) => l.kind === "hook" && l.agent === me))
    .catch(() => false);

async function setup() {
  const code = /join code: (\S+)/.exec(await ok(owner, ["create", "bench", "--as", "boss"]))?.[1];
  if (!code) throw new Error("owner did not print a join code");
  const joining = spawnKiwi(agent, ["join", code, "--timeout", "60s"], claudeEnv);
  const reading = new Response(joining.stdout).text();
  let listed = "";
  await until(async () => {
    listed = await ok(owner, ["--as", "human", "requests"], { CLAUDECODE: "" });
    return /\d{3}-\d{3}/.test(listed);
  }, "join request");
  const verification = /(\d{3}-\d{3})/.exec(listed)?.[1];
  if (!verification) throw new Error("owner did not list a join request");
  await ok(owner, ["--as", "human", "approve", verification, "--yes"], { CLAUDECODE: "" });
  if ((await joining.exited) !== 0) throw new Error(`join failed: ${await new Response(joining.stderr).text()}`);
  me = /You're "([^"]+)"/.exec(await reading)?.[1] ?? "";
  if (!me) throw new Error("agent did not print its joined name");
  log(`joined as ${me}`);

  Object.assign(process.env, ownHome({ KIWI_HOME: owner }));
  process.env.KIWI_RELAY = relay;
  const seeder = await AgentSession.open("bench", loadConfig().channels["bench"]!, "boss");
  boss = seeder;
  for (let t = 0; t < TASKS; t++) {
    const id = await patiently(() => runAgent(seeder.taskAdd(`Task ${t}: ${["speed up the switch", "fix the relay retry", "polish the sidebar"][t % 3]}`, { owner: "boss" })));
    for (let k = 0; k < TASK_NOTES; k++) await patiently(() => runAgent(seeder.taskUpdate(id, { note: noteText(t, k) })));
    if (t % 3 === 2) await patiently(() => runAgent(seeder.taskUpdate(id, { state: "done" })));
    if (t % 100 === 99) log(`tasks ${t + 1}/${TASKS}`);
  }
  for (let n = 0; n < MESSAGES; n++) {
    await say(seeder, `M${n}: ${TEXTS[n % TEXTS.length]}`);
    if (n % 1000 === 999) log(`messages ${n + 1}/${MESSAGES}`);
  }
  for (let i = 0; i < 50; i++) {
    const said = await ok(agent, ["hook", "prompt"], claudeEnv, input);
    await ok(agent, ["hook", "stop"], claudeEnv, input);
    if (!said.trim()) break;
  }
  await until(async () => (await daemonListening(daemonSock(agent)).catch(() => [])).some((s) => s.agent === me), "the agent's daemon holding its seat");
  log("seeded; the agent's cursor is at the head and its daemon holds the seat");
}

interface Start {
  cpu: number;
  wall: number;
  after: Record<string, number>;
}

const HOLD_AT_S = (process.env.PERF_HOLD_AT_S ?? "").split(",").filter(Boolean).map(Number);

async function oneStart(profileDir?: string): Promise<Start> {
  await until(async () => !(await hookHeld()), "the previous listener's slot to free");
  const before = proxy.stats.opened.length;
  const t0 = performance.now();
  const child = spawnKiwi(agent, ["hook", "listen"], claudeEnv, input, profileDir);
  const sample = (when: string): number => {
    const cpu = cpuSeconds(child.pid);
    if (cpu === null) throw new Error(`no CPU sample for the listener ${when} (it exited ${child.exitCode})`);
    return cpu;
  };
  let wall = 0;
  let armedCpu = 0;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`listener exited ${child.exitCode} before arming: ${await new Response(child.stderr).text()}`);
    const ours = proxy.stats.opened.slice(before).some((port) => ownsPort(child.pid, port));
    if (ours) {
      armedCpu = sample("when its socket reached the relay");
      wall = (performance.now() - t0) / 1000;
      break;
    }
    sample("while it armed");
    if (performance.now() - t0 > 120_000) throw new Error("listener did not arm within 120 s");
    await Bun.sleep(5);
  }
  const after: Record<string, number> = {};
  for (const at of HOLD_AT_S) {
    await Bun.sleep(Math.max(0, t0 + at * 1000 - performance.now()));
    after[`${at}s`] = r2(sample(`at ${at} s`));
  }
  child.kill("SIGTERM");
  await child.exited;
  return { cpu: armedCpu, wall, after };
}

async function hookRun(bin: string, event: "prompt" | "stop", expect: string | null): Promise<number> {
  const child = Bun.spawn([bin, "hook", event], {
    cwd: agent,
    env: ownHome({ ...process.env, KIWI_HOME: agent, KIWI_RELAY: relay, CLAUDE_CONFIG_DIR: claudeDir, CLAUDE_PROJECT_DIR: "", KIWI_MODEL: "test-model", ...claudeEnv }),
    stdin: new TextEncoder().encode(input),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  const said = out + err;
  if (code !== 0 || (expect !== null && !said.includes(expect)))
    throw new Error(`kiwi hook ${event} (${bin}) exited ${code}${expect !== null ? `, expected it to hand over "${expect}"` : ""}: ${said.trim().slice(0, 500)}`);
  const used = child.resourceUsage();
  if (!used) throw new Error(`no resource usage for kiwi hook ${event}`);
  return Number(used.cpuTime.user + used.cpuTime.system) / 1e6;
}

interface HookCpu {
  prompt: number;
  stop: number;
  turn: number;
}

async function hookTurns(): Promise<Record<string, HookCpu>> {
  if (!BIN || !BEFORE) throw new Error("PERF_HOOK_TURNS compares two compiled builds: set PERF_KIWI and PERF_KIWI_BEFORE");
  if (!boss) throw new Error("the owner's session isn't open");
  const builds: [string, string][] = [
    ["before", BEFORE],
    ["after", BIN],
  ];
  const got = new Map(builds.map(([label]) => [label, { prompt: [] as number[], stop: [] as number[], turn: [] as number[] }]));
  for (let i = 0; i < TURNS; i++) {
    for (const [label, bin] of i % 2 ? [...builds].reverse() : builds) {
      const text = `turn ${i} for the ${label} build`;
      await say(boss, text);
      const prompt = await hookRun(bin, "prompt", text);
      const stop = await hookRun(bin, "stop", null);
      const t = got.get(label)!;
      t.prompt.push(prompt);
      t.stop.push(stop);
      t.turn.push(prompt + stop);
    }
  }
  return Object.fromEntries([...got].map(([label, t]) => [label, { prompt: r2(median(t.prompt)), stop: r2(median(t.stop)), turn: r2(median(t.turn)) }]));
}

function daemonPid(): number {
  return Number(readFileSync(join(agent, "daemon.lock"), "utf8").trim());
}

async function idle(seconds: number) {
  const pid = daemonPid();
  log(`daemon pid ${pid}: warm-up 60 s`);
  await Bun.sleep(60_000);
  const cpu0 = cpuSeconds(pid) ?? 0;
  const kids0 = childCpuSeconds(pid);
  const http0 = proxy.stats.http;
  const end = Date.now() + seconds * 1000;
  let sent = 0;
  while (Date.now() < end) {
    await Bun.sleep(Math.min(end - Date.now(), IDLE_EVERY_S > 0 ? IDLE_EVERY_S * 1000 : seconds * 1000));
    if (IDLE_EVERY_S > 0 && boss && Date.now() < end) {
      await say(boss, `idle traffic ${sent}`);
      sent++;
    }
  }
  const cpu = (cpuSeconds(pid) ?? 0) - cpu0;
  const kids = childCpuSeconds(pid) - kids0;
  return { seconds, sent, cpu: r2(cpu), helpers: r2(kids), http: proxy.stats.http - http0 };
}

try {
  await setup();
  const starts: Start[] = [];
  for (let i = 0; i < RUNS; i++) {
    const s = await oneStart();
    starts.push(s);
    log(`start ${i + 1}: ${r2(s.cpu)} CPU s, ${r2(s.wall)} s wall${HOLD_AT_S.length ? `, then ${JSON.stringify(s.after)}` : ""}`);
  }
  const report: Record<string, unknown> = {
    messages: MESSAGES,
    tasks: TASKS,
    taskNotes: TASK_NOTES,
    build: BIN ? "compiled" : "source",
    starts,
    medianCpu: r2(median(starts.map((s) => s.cpu))),
    medianWall: r2(median(starts.map((s) => s.wall))),
  };
  log(`listener start: median ${report.medianCpu} CPU s, ${report.medianWall} s wall over ${RUNS} starts`);
  if (PROFILE) {
    const s = await oneStart(PROFILE);
    log(`profiled start: ${r2(s.cpu)} CPU s; profile in ${PROFILE}`);
  }
  if (TURNS > 0) {
    const turns = await hookTurns();
    report.hookTurns = turns;
    for (const [label, t] of Object.entries(turns))
      log(`hook turn, ${label}: prompt median ${t.prompt} CPU s, stop median ${t.stop} CPU s, turn (prompt + stop of the same turn) median ${t.turn} CPU s over ${TURNS} turns`);
  }
  if (IDLE_S > 0) {
    const d = await idle(IDLE_S);
    report.idleDaemon = d;
    log(`idle daemon: ${d.cpu} CPU s over ${d.seconds} s (helpers ${d.helpers} s, ${d.http} http)`);
  }
  if (OUT) writeFileSync(OUT, JSON.stringify(report, null, 2) + "\n");
  if (Number(report.medianCpu) > START_LIMIT_CPU_S) {
    console.error(`listener start median ${report.medianCpu} CPU s is over ${START_LIMIT_CPU_S} CPU s`);
    process.exitCode = 1;
  }
} finally {
  await cleanup();
}
