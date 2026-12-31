import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { peekInvite } from "@kiwi/core/invite.ts";
import { personaOf, type Persona } from "@kiwi/core/personality.ts";
import { PRESETS } from "@kiwi/core/presets.ts";
import type { Config, SeatRecord } from "../src/config/file.ts";
import { daemonSock, stopDaemon, type PairedMachine } from "../src/daemon.ts";
import type { Revived, RunnerEntry } from "../src/headless/registry.ts";
import { saveMachine } from "../src/machine.ts";
import { startRelay } from "../src/relay/bun.ts";
import { spawnOwned, spawnOwnedSync } from "./owned.ts";
import { kiwiCmd, pairComputer, setupChannel, type OwnerSetup, type PairedComputer } from "./owner.ts";

interface StubControl {
  autoListen?: boolean;
  replyPrefix?: string;
  failResume?: boolean;
  failTurn?: boolean;
  refuse?: "stays" | "exits";
  hangTurn?: boolean;
  ignoreEof?: boolean;
  model?: string;
  say?: string;
}

interface StubEvent {
  ev: "spawn" | "input" | "listened" | "replied" | "exit";
  pid: number;
  as?: string;
  channel?: string;
  sid?: string;
  isResume?: boolean;
  argv?: string[];
  cwd?: string;
  token?: string;
  content?: string;
  out?: string;
  err?: string;
  code?: number | null;
}

export interface HeadlessE2e {
  readonly home: string;
  readonly projectDir: string;
  readonly relayUrl: string;
  readonly port: number;
  readonly owner: OwnerSetup;
  readonly computer: PairedComputer | null;
  stopRelay(): Promise<void>;
  startRelay(): Promise<void>;
  restartRelay(downMs?: number): Promise<void>;
  setStub(patch: Partial<StubControl>): void;
  kiwi(args: string[], opts?: { cwd?: string; env?: Record<string, string> }): Promise<{ code: number; stdout: string; stderr: string }>;
  spawnCoordinator(opts?: { handle?: string; nick?: string; model?: string; admit?: boolean }): Promise<{ handle: string; dir: string; log: string; nonce: string }>;
  admitByNonce(nonce: string, persona?: Persona): Promise<void>;
  admitSpawned(leadPk: string): Promise<number>;
  events(handle?: string): StubEvent[];
  liveAgents(handle?: string): number[];
  runnerPid(handle: string): number | null;
  seatHolder(handle: string): number | null;
  daemonPid(): number | null;
  killAgent(handle: string, signal?: NodeJS.Signals): number[];
  killRunner(handle: string, signal?: NodeJS.Signals): number | null;
  revive(): Promise<Revived>;
  stopDaemon(): Promise<void>;
  readConfig(): Config;
  readRunners(): RunnerEntry[];
  readLog(handle: string): string;
  until<T>(fn: () => T | null | undefined | false | Promise<T | null | undefined | false>, label: string, ms?: number): Promise<T>;
  close(): Promise<void>;
}

const STRIP_PREFIXES = ["ANTIGRAVITY_", "CLAUDE", "CODEX_", "GEMINI_", "CURSOR_", "OPENCODE", "GROK_", "MIMOCODE", "ZCODE_", "PI_CODING_", "REX_"];
const STRIP_EXACT = new Set(["AI_AGENT", "KIWI_AS", "KIWI_CHANNEL", "KIWI_SEAT_TOKEN", "KIWI_LOOP", "KIWI_LOOP_TASK", "KIWI_HARNESS", "KIWI_MODEL"]);

function cleanEnv(base: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined || STRIP_EXACT.has(k) || STRIP_PREFIXES.some((p) => k.startsWith(p))) continue;
    out[k] = v;
  }
  return out;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists under another user; ESRCH means it is gone.
    return err instanceof Error && "code" in err && err.code === "EPERM";
  }
}

function killQuiet(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch {
    // Process already exited before the signal arrived.
  }
}

function writeStub(binPath: string, logPath: string, pidPath: string, controlPath: string): void {
  const script = `#!/usr/bin/env bun
import { appendFileSync, readFileSync } from "node:fs";
const logPath = ${JSON.stringify(logPath)};
const pidPath = ${JSON.stringify(pidPath)};
const controlPath = ${JSON.stringify(controlPath)};
const readControl = () => {
  try {
    return JSON.parse(readFileSync(controlPath, "utf8"));
  } catch {
    return {};
  }
};
const note = (row) => appendFileSync(logPath, JSON.stringify(row) + "\\n");
const acp = process.argv.includes("acp");
const say = (row) => process.stdout.write(JSON.stringify(row) + "\\n");
const tell = (update) => say({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update } });
const isResume = process.argv.includes("--resume");
const sid = isResume ? process.argv[process.argv.indexOf("--resume") + 1] : "sess-" + process.pid + "-" + Date.now();
appendFileSync(pidPath, JSON.stringify({ pid: process.pid, as: process.env.KIWI_AS ?? "" }) + "\\n");
note({
  ev: "spawn",
  pid: process.pid,
  as: process.env.KIWI_AS,
  channel: process.env.KIWI_CHANNEL,
  sid,
  isResume,
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  token: process.env.KIWI_SEAT_TOKEN,
});
const boot = readControl();
if (boot.failResume && isResume) {
  process.stderr.write("No conversation found with session ID: " + sid + "\\n");
  process.exit(1);
}
if (!acp) process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: sid, model: boot.model ?? "claude-opus-4-6" }) + "\\n");
const decoder = new TextDecoder();
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk, { stream: true });
  let idx = buf.indexOf("\\n");
  while (idx >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    idx = buf.indexOf("\\n");
    if (!line) continue;
    let parsed = null;
    try {
      parsed = JSON.parse(line);
    } catch {
      parsed = null;
    }
    if (acp && parsed?.method !== "session/prompt") {
      if (parsed?.id !== undefined) say({ jsonrpc: "2.0", id: parsed.id, result: parsed.method === "session/new" ? { sessionId: sid } : {} });
      continue;
    }
    const content = acp ? parsed.params.prompt[0].text : (parsed?.message?.content ?? line);
    note({ ev: "input", pid: process.pid, as: process.env.KIWI_AS, sid, content });
    const ctl = readControl();
    if (ctl.hangTurn) {
      await new Promise(() => {});
    }
    if (acp && ctl.refuse) {
      say({ jsonrpc: "2.0", id: parsed.id, error: { code: -32600, message: "Invalid request: another turn is already in progress" } });
      await Bun.sleep(100);
      if (ctl.refuse === "exits") process.exit(1);
      tell({ sessionUpdate: "usage_update", used: 1, size: 2 });
      continue;
    }
    if (ctl.failTurn) {
      process.stdout.write(JSON.stringify({ type: "result", subtype: "error", is_error: true, errors: ["stub turn failure"] }) + "\\n");
      continue;
    }
    const handed = typeof content === "string" ? [...content.matchAll(/^[^\\n(]+ \\(#(\\d+)\\): (?=\\S)/gm)].at(-1) : undefined;
    if (ctl.autoListen !== false && typeof content === "string" && (handed || content.includes("listen --now"))) {
      const cmd = content.includes("--for-me") ? ["kiwi", "listen", "--now", "--for-me"] : ["kiwi", "listen", "--now"];
      const r = handed ? null : Bun.spawnSync(cmd, { cwd: process.cwd(), env: process.env, stdout: "pipe", stderr: "pipe" });
      const out = r ? r.stdout.toString() : content;
      const err = r ? r.stderr.toString() : "";
      note({ ev: "listened", pid: process.pid, as: process.env.KIWI_AS, sid, code: r ? r.exitCode : 0, out, err });
      if (ctl.replyPrefix && out.trim()) {
        const hit = handed ?? /^#(\\d+)\\s/m.exec(out);
        const replyArgs = hit ? ["kiwi", "reply", hit[1], ctl.replyPrefix + " #" + hit[1]] : ["kiwi", "send", ctl.replyPrefix];
        const sent = Bun.spawnSync(replyArgs, { cwd: process.cwd(), env: process.env, stdout: "pipe", stderr: "pipe" });
        note({ ev: "replied", pid: process.pid, as: process.env.KIWI_AS, sid, code: sent.exitCode, out: sent.stdout.toString(), err: sent.stderr.toString() });
      }
    }
    if (acp) {
      tell({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: ctl.say ?? "ok" } });
      say({ jsonrpc: "2.0", id: parsed.id, result: { stopReason: "end_turn" } });
      continue;
    }
    process.stdout.write(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: ctl.say ?? "ok" }] } }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "ok" }) + "\\n");
  }
}
if (readControl().ignoreEof) {
  await new Promise(() => {});
}
note({ ev: "exit", pid: process.pid, as: process.env.KIWI_AS, sid, code: 0 });
`;
  writeFileSync(binPath, script);
  chmodSync(binPath, 0o755);
}

function initGitRepo(dir: string): void {
  const env = { ...process.env, GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.com", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.com" };
  spawnOwnedSync(["git", "init", "-b", "main"], { cwd: dir, env });
  writeFileSync(join(dir, "README.md"), "# test\n");
  spawnOwnedSync(["git", "add", "."], { cwd: dir, env });
  spawnOwnedSync(["git", "commit", "-m", "init"], { cwd: dir, env });
}

function allBindings(cfg: Config): SeatRecord[] {
  return Object.values(cfg.bindings ?? {}).flatMap((v) => (Array.isArray(v) ? v : [v]));
}

export async function createHeadlessE2e(
  opts: { harness?: "claude" | "kimi"; delegate?: boolean; stub?: StubControl; claudeConfigDir?: string; env?: Record<string, string> } = {},
): Promise<HeadlessE2e> {
  const root = mkdtempSync(join(tmpdir(), "kiwi-headless-e2e-"));
  const home = join(root, "home");
  const dataDir = join(root, "relay-data");
  const projectDir = join(root, "project");
  const stubDir = join(root, "stub-bin");
  const claudeDir = opts.claudeConfigDir ?? join(root, "claude-empty");
  const logPath = join(root, "stub-events.jsonl");
  const pidPath = join(root, "stub-pids.jsonl");
  const controlPath = join(root, "stub-control.json");
  for (const d of [home, dataDir, projectDir, stubDir, claudeDir]) mkdirSync(d, { recursive: true });
  initGitRepo(projectDir);

  let control: StubControl = { autoListen: true, model: "claude-opus-4-6", ...opts.stub };
  writeFileSync(controlPath, JSON.stringify(control));
  const harness = opts.harness ?? "claude";
  writeStub(join(stubDir, harness), logPath, pidPath, controlPath);

  let server: ReturnType<typeof startRelay> | null = startRelay({ port: 0, hostname: "127.0.0.1", dataDir, devNoRateLimits: true });
  const port = Number(server.url.port);
  const relayUrl = server.url.origin;
  const owner = await setupChannel(relayUrl, { ownerName: "owner", personName: "owner" });

  let computer: PairedComputer | null = null;
  if (opts.delegate) {
    computer = await pairComputer(owner.person, "test-box");
    const prevHome = process.env.KIWI_HOME;
    process.env.KIWI_HOME = home;
    try {
      const paired: PairedMachine = {
        identity: computer.machine,
        label: "test-box",
        relay: relayUrl,
        cert: computer.cert,
        person: { pk: owner.person.pk, xpk: owner.person.xpk!, name: "owner" },
      };
      saveMachine(paired);
    } finally {
      if (prevHome === undefined) delete process.env.KIWI_HOME;
      else process.env.KIWI_HOME = prevHome;
    }
    await owner.ownerCh.delegate({ pk: computer.machine.pk, xpk: computer.machine.xpk! }, owner.person.pk);
  }

  const baseEnv = (): Record<string, string> => ({
    ...cleanEnv(process.env),
    KIWI_HOME: home,
    KIWI_RELAY: relayUrl,
    KIWI_NO_HOOKS: "1",
    CLAUDE_CONFIG_DIR: claudeDir,
    PATH: `${stubDir}:${process.env.PATH ?? ""}`,
    ...opts.env,
  });

  const kiwi = async (args: string[], runOpts: { cwd?: string; env?: Record<string, string> } = {}): Promise<{ code: number; stdout: string; stderr: string }> => {
    const p = spawnOwned(kiwiCmd(args), {
      cwd: runOpts.cwd ?? projectDir,
      env: { ...baseEnv(), ...runOpts.env },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
    return { code, stdout, stderr };
  };

  const readConfig = (): Config => {
    try {
      return JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as Config;
    } catch {
      // No config written yet: return an empty config shape.
      return { channels: {} };
    }
  };

  const readRunners = (): RunnerEntry[] => {
    try {
      const parsed: unknown = JSON.parse(readFileSync(join(home, "agents", "runners.json"), "utf8"));
      return Array.isArray(parsed) ? (parsed as RunnerEntry[]) : [];
    } catch {
      // No runners registry written yet.
      return [];
    }
  };

  const readLog = (handle: string): string => {
    try {
      return readFileSync(join(home, "agents", "logs", `${handle}.log`), "utf8");
    } catch {
      // Log file not created yet.
      return "";
    }
  };

  const events = (handle?: string): StubEvent[] => {
    if (!existsSync(logPath)) return [];
    const all = readFileSync(logPath, "utf8")
      .split("\n")
      .filter((l) => l.trim())
      .flatMap((l) => {
        try {
          return [JSON.parse(l) as StubEvent];
        } catch {
          // Ignore a partial trailing line if read mid-append.
          return [];
        }
      });
    return handle ? all.filter((e) => e.as === handle) : all;
  };

  const stubPids = (handle?: string): number[] => {
    if (!existsSync(pidPath)) return [];
    const seen = new Set<number>();
    for (const line of readFileSync(pidPath, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line) as { pid?: number; as?: string };
        if (typeof row.pid === "number" && (!handle || row.as === handle)) seen.add(row.pid);
      } catch {
        // Ignore a partial trailing line if read mid-append.
      }
    }
    return [...seen];
  };

  const liveAgents = (handle?: string): number[] => stubPids(handle).filter(pidAlive);

  // The process that holds the seat for an agent: its own `kiwi run` runner in TypeScript, the
  // daemon itself in the Rust daemon, which hosts every agent in-process.
  const seatHolder = (handle: string): number | null => {
    const pid = allBindings(readConfig()).find((b) => b.as === handle && b.hold?.holder)?.hold?.holder?.pid ?? null;
    return pid !== null && pidAlive(pid) ? pid : null;
  };

  const runnerPid = (handle: string): number | null => seatHolder(handle);

  // The daemon's pid, from its lock file.
  const daemonPid = (): number | null => {
    try {
      const pid = Number(readFileSync(join(home, "daemon.lock"), "utf8").trim());
      return Number.isInteger(pid) && pid > 0 && pidAlive(pid) ? pid : null;
    } catch {
      // No daemon running.
      return null;
    }
  };

  const until = async <T>(fn: () => T | null | undefined | false | Promise<T | null | undefined | false>, label: string, ms = 30_000): Promise<T> => {
    const end = Date.now() + ms;
    for (;;) {
      const value = await fn();
      if (value) return value;
      if (Date.now() > end) throw new Error(`timed out waiting for ${label}`);
      await Bun.sleep(100);
    }
  };

  const admitByNonce = async (nonce: string, persona?: Persona): Promise<void> => {
    await until(async () => {
      const reqs = await owner.ownerCh.requests({ person: owner.person.pk });
      const r = reqs.find((x) => x.invite?.kind === "live" && x.invite.invite.nonce === nonce);
      if (!r) return false;
      if (r.check === "unchecked") {
        await owner.ownerCh.checkRequest(r);
        return false;
      }
      if (r.check === "ready" && r.code) {
        await owner.ownerCh.approve(r, persona ? { persona } : undefined, { person: owner.person.pk });
        return true;
      }
      return false;
    }, `admission for invite ${nonce}`);
  };

  const admitSpawned = async (leadPk: string): Promise<number> => {
    let admitted = 0;
    const reqs = await owner.ownerCh.requests({ person: owner.person.pk, inviters: [leadPk] });
    for (const r of reqs) {
      if (r.kind !== "agent" || r.invite?.kind !== "live" || r.invite.invite.by !== leadPk || r.invite.invite.persona) continue;
      if (r.check === "unchecked") await owner.ownerCh.checkRequest(r);
      else if (r.check === "ready" && r.code) {
        await owner.ownerCh.approve(r, undefined, { person: owner.person.pk });
        admitted++;
      }
    }
    return admitted;
  };

  const spawnCoordinator = async (spawnOpts: { handle?: string; nick?: string; model?: string; admit?: boolean } = {}) => {
    const handle = spawnOpts.handle ?? "clever-fox";
    const nick = spawnOpts.nick ?? "Coordinator";
    const leadPreset = PRESETS.find((p) => p.id === "lead")!;
    const invite = await owner.ownerCh.mintInvite({ handle, nick, persona: leadPreset });
    const nonce = peekInvite(invite)!.nonce;
    const args = [
      "spawn",
      "--code",
      owner.code,
      "--as",
      handle,
      "--folder",
      projectDir,
      "--invite",
      invite,
      "--harness",
      harness,
      "--nick",
      nick,
      "--relay",
      relayUrl,
      ...(spawnOpts.model ? ["--model", spawnOpts.model] : []),
      "--json",
    ];
    const ran = await kiwi(args);
    if (ran.code !== 0) throw new Error(`spawnCoordinator failed (${ran.code}): ${ran.stderr || ran.stdout}`);
    const parsed = JSON.parse(ran.stdout.trim().split("\n").at(-1) ?? "{}") as { handle: string; dir: string; place: string };
    if (spawnOpts.admit !== false) {
      await admitByNonce(nonce, personaOf(leadPreset));
      await until(() => events(handle).some((e) => e.ev === "input"), `${handle} initial brief`);
    }
    return { handle: parsed.handle, dir: parsed.dir, log: parsed.place, nonce };
  };

  const stopRelayFn = async (): Promise<void> => {
    if (!server) return;
    server.stop(true);
    server = null;
    await Bun.sleep(50);
  };

  const startRelayFn = async (): Promise<void> => {
    if (server) return;
    server = startRelay({ port, hostname: "127.0.0.1", dataDir, devNoRateLimits: true });
    await until(async () => {
      try {
        return (await fetch(`${relayUrl}/`)).status > 0;
      } catch {
        // Relay socket not accepting connections yet.
        return false;
      }
    }, "restarted relay");
  };

  const restartRelay = async (downMs = 200): Promise<void> => {
    await stopRelayFn();
    if (downMs > 0) await Bun.sleep(downMs);
    await startRelayFn();
  };

  const setStub = (patch: Partial<StubControl>): void => {
    control = { ...control, ...patch };
    writeFileSync(controlPath, JSON.stringify(control));
  };

  const killAgent = (handle: string, signal: NodeJS.Signals = "SIGKILL"): number[] => {
    const live = liveAgents(handle);
    for (const pid of live) killQuiet(pid, signal);
    return live;
  };

  const killRunner = (handle: string, signal: NodeJS.Signals = "SIGKILL"): number | null => {
    const pid = runnerPid(handle);
    if (pid !== null) killQuiet(pid, signal);
    return pid;
  };

  const revive = async (): Promise<Revived> => {
    const r = await kiwi(["run", "--revive", "--json"]);
    if (r.code !== 0) throw new Error(`kiwi run --revive failed (${r.code}): ${r.stderr || r.stdout}`);
    return JSON.parse(r.stdout.trim().split("\n").at(-1) ?? "{}") as Revived;
  };

  const stopDaemonFn = async (): Promise<void> => {
    await stopDaemon(daemonSock(home), home);
  };

  const close = async (): Promise<void> => {
    await stopDaemonFn().catch(() => {
      // Daemon may already be stopped.
    });
    const holders = allBindings(readConfig())
      .map((b) => b.hold?.holder?.pid)
      .filter((p): p is number => typeof p === "number" && p > 0);
    for (const pid of holders) killQuiet(pid, "SIGTERM");
    for (const pid of liveAgents()) killQuiet(pid, "SIGTERM");
    await Bun.sleep(150);
    for (const pid of holders.filter(pidAlive)) killQuiet(pid, "SIGKILL");
    for (const pid of liveAgents()) killQuiet(pid, "SIGKILL");
    await stopRelayFn();
    rmSync(root, { recursive: true, force: true });
  };

  return {
    home,
    projectDir,
    relayUrl,
    port,
    owner,
    computer,
    stopRelay: stopRelayFn,
    startRelay: startRelayFn,
    restartRelay,
    setStub,
    kiwi,
    spawnCoordinator,
    admitByNonce,
    admitSpawned,
    events,
    liveAgents,
    runnerPid,
    seatHolder,
    daemonPid,
    killAgent,
    killRunner,
    revive,
    stopDaemon: stopDaemonFn,
    readConfig,
    readRunners,
    readLog,
    until,
    close,
  };
}
