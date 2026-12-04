import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as joinPath } from "node:path";
import { loadConfig, updateConfig, type Config } from "../src/config.ts";
import { processStart } from "../src/pid.ts";
import { seatsAt, type Binding } from "../src/seats.ts";
import { hooksFixture } from "./hooks-fixture.ts";
import { spawnOwned } from "./owned.ts";

setDefaultTimeout(120_000);

const fixture = hooksFixture({ prefix: "kiwi-legacy-seat", sessionId: "claude-first", channel: "legacy", transport: { kind: "direct" } });
const { agent, ok, until, spawn } = fixture;
const alias = "legacy";
let me = "";

const inAgent = <T>(f: () => T): T => {
  const was = process.env.KIWI_HOME;
  process.env.KIWI_HOME = agent;
  try {
    return f();
  } finally {
    if (was === undefined) delete process.env.KIWI_HOME;
    else process.env.KIWI_HOME = was;
  }
};

const seatAt = (c: Config): string => {
  const at = Object.keys(c.bindings ?? {}).find((d) => seatsAt(c, d).some((b) => b.as === me));
  if (!at) throw new Error("no folder holds the seat");
  return at;
};

const seatOf = (as: string): Binding | undefined =>
  inAgent(() =>
    Object.keys(loadConfig().bindings ?? {})
      .flatMap((d) => seatsAt(loadConfig(), d))
      .find((b) => b.as === as),
  );

const mySeat = (): Binding | undefined => seatOf(me);

const code = (): string => inAgent(() => loadConfig().channels[alias]!.code);

const legacy = (name: string): Binding => JSON.parse(readFileSync(joinPath(import.meta.dir, "fixtures", "legacy-seats", `${name}.json`), "utf8")) as Binding;

const setSeat = (record: Binding): void =>
  inAgent(() => {
    updateConfig((c) => {
      const at = seatAt(c);
      c.bindings![at] = seatsAt(c, at).map((b) => (b.as === me ? record : b));
    });
  });

const setSeats = (records: Binding[]): void =>
  inAgent(() => {
    updateConfig((c) => {
      c.bindings![seatAt(c)] = records;
    });
  });

const rewriteConfig = (change: (c: Config) => void): void => {
  const path = joinPath(agent, "config.json");
  const c = JSON.parse(readFileSync(path, "utf8")) as Config;
  change(c);
  writeFileSync(path, `${JSON.stringify(c, null, 2)}\n`);
};

const shells = mkdtempSync(joinPath(tmpdir(), "kiwi-legacy-seat-shells-"));
const mcodeShell = joinPath(shells, "mcode");
symlinkSync("/bin/sh", mcodeShell);
const socket = joinPath(shells, "tmux-sock");
const tmux = joinPath(shells, "tmux");
writeFileSync(tmux, ["#!/bin/sh", 'case "$7" in', `  %9) printf '%s\\t%s\\t%s\\n' ${process.pid} 4242 legacy:0.0 ;;`, "  *) exit 1 ;;", "esac", ""].join("\n"), { mode: 0o755 });
const inPane = {
  CLAUDECODE: "",
  CLAUDE_CODE_SESSION_ID: "",
  CLAUDE_PID: "",
  AI_AGENT: "",
  CODEX_THREAD_ID: "",
  GROK_SESSION_ID: "",
  OPENCODE_SESSION_ID: "",
  GEMINI_CLI: "",
  CURSOR_AGENT: "",
  MIMOCODE: "",
  PI_CODING_AGENT: "",
  KIWI_PI_SESSION: "",
  ZCODE_RUNTIME_ENV: "",
  ANTIGRAVITY_AGENT: "",
  ANTIGRAVITY_CONVERSATION_ID: "",
  KIWI_HARNESS: "",
  KIWI_SEAT_TOKEN: "",
  KIWI_UP: "",
  TERM: "xterm",
  NO_COLOR: "",
  TMUX: `${socket},1,0`,
  TMUX_PANE: "%9",
  KIWI_TMUX: tmux,
};
const terminal = { ...inPane, TMUX: "", TMUX_PANE: "", KIWI_TMUX: "" };
const claude = { ...inPane, CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "claude-session" };
const DEAD = 2 ** 22 + 23457;

const run = async (args: string[], env: Record<string, string>) => {
  const child = spawn(agent, args, env);
  const [err, exit] = await Promise.all([new Response(child.stderr).text(), child.exited]);
  return { exit, err };
};

let gates = 0;
const startJoin = (args: string[]) => {
  const gate = joinPath(shells, `go-${++gates}`);
  const child = spawn(agent, args, inPane, undefined, [mcodeShell, "-c", 'while [ ! -e "$0" ]; do sleep 0.05; done; timeout 60 "$@"; exit $?', gate]);
  const timer = setTimeout(() => child.kill(), 60_000);
  return {
    pid: child.pid,
    release: () => writeFileSync(gate, ""),
    done: async (): Promise<{ exit: number; err: string }> => {
      const [err, exit] = await Promise.all([new Response(child.stderr).text(), child.exited]);
      clearTimeout(timer);
      return { exit, err };
    },
  };
};

const join = async (args: string[]) => {
  const started = startJoin(args);
  started.release();
  return started.done();
};

const withListener = async (check: () => Promise<void>): Promise<void> => {
  const listener = spawn(agent, ["--as", me, "listen", "--once", "--timeout", "2m"], terminal);
  try {
    await check();
  } finally {
    listener.kill();
    await listener.exited;
  }
};

beforeAll(async () => {
  await fixture.start();
  me = fixture.me;
});

afterAll(async () => {
  await fixture.dispose();
  rmSync(shells, { recursive: true, force: true });
});

test("a seat made before its harness was known, whose process this session is, becomes an mcode seat with its pane and reads reachable", async () => {
  const started = startJoin(["--as", me, "join"]);
  const record: Binding = { ...legacy("with-continuity"), alias, as: me, pid: started.pid, started: processStart(started.pid)!, at: Date.now() };
  setSeat(record);
  const other = startJoin(["--as", me, "wake"]);
  other.release();
  expect((await other.done()).exit).toBe(0);
  expect(mySeat()).toEqual(record);
  started.release();
  const { exit, err } = await started.done();
  expect(exit, err).toBe(0);
  expect(err).toContain("recorded mcode and the tmux pane it runs in (%9)");
  expect(mySeat()).toMatchObject({ harness: "mcode", pid: started.pid, tmux: { socket, pane: "%9", where: { server: "4242", address: "legacy:0.0" } } });
  expect(mySeat()?.plain).toBeUndefined();
  await withListener(async () => {
    await until(async () => (await ok(agent, ["status"], terminal)).includes("reachable · wakes via typing into its tmux pane"), "status reading the upgraded seat");
    expect(await ok(agent, ["wake"], terminal)).toContain("wakes via typing into its tmux pane");
  });
});

test("a seat that records no session or process stays as it is, and the join prints the code rejoin that takes it back", async () => {
  const record: Binding = { ...legacy("without-continuity"), alias, as: me, at: Date.now() };
  setSeat(record);
  const { exit, err } = await join(["--as", me, "join"]);
  expect(exit, err).toBe(0);
  expect(err).toContain(`kiwi join ${code()} --as ${me}`);
  expect(mySeat()).toEqual(record);
  await withListener(async () => {
    await until(async () => (await ok(agent, ["wake"], terminal)).includes("can't be woken"), "the daemon reading the seat the join left alone");
  });
});

test("a plain join with no --as, on a machine in several channels, still says which code rejoin takes the seat back", async () => {
  const record: Binding = { ...legacy("without-continuity"), alias, as: me, at: Date.now() };
  setSeat(record);
  inAgent(() =>
    updateConfig((c) => {
      c.channels.other = { roomId: "0".repeat(32), ownerPk: "o", ownerXpk: "x", epoch: 0, keys: {}, relay: "http://127.0.0.1:1", code: "mc2-other" } as never;
    }),
  );
  try {
    const { exit, err } = await join(["join"]);
    expect(exit).not.toBe(0);
    expect(err).toContain(`kiwi join ${code()} --as ${me}`);
    expect(mySeat()).toEqual(record);
  } finally {
    inAgent(() =>
      updateConfig((c) => {
        delete c.channels.other;
      }),
    );
  }
});

test("another session that names the handle with --as upgrades nothing", async () => {
  const record: Binding = { ...legacy("with-continuity"), alias, as: me, pid: process.pid, started: processStart(process.pid)!, at: Date.now() };
  setSeat(record);
  const { err } = await join(["--as", me, "join"]);
  expect(err).not.toContain("was made before Kiwi knew its harness");
  expect(mySeat()).toEqual(record);
});

test("a bare join upgrades the one seat it can prove beside a neighbor with nothing to prove", async () => {
  const started = startJoin(["join"]);
  const mine: Binding = { ...legacy("with-continuity"), alias, as: me, pid: started.pid, started: processStart(started.pid)!, at: Date.now() };
  const theirs: Binding = { ...legacy("without-continuity"), alias, as: "neighbor", at: Date.now() };
  setSeats([mine, theirs]);
  started.release();
  const { exit, err } = await started.done();
  expect(exit, err).toBe(0);
  expect(err).toContain("recorded mcode");
  expect(err).not.toContain("--as neighbor");
  expect(seatOf(me)).toMatchObject({ harness: "mcode", pid: started.pid, tmux: { socket, pane: "%9" } });
  expect(seatOf("neighbor")).toEqual(theirs);
});

test("a session that names a harness-less seat whose process is gone gets no harness written for it, only the code rejoin", async () => {
  const record: Binding = { ...legacy("with-continuity"), alias, as: me, pid: DEAD, started: "gone:1", at: Date.now() };
  setSeat(record);
  const { exit, err } = await run(["--as", me, "join"], claude);
  expect(exit, err).toBe(0);
  expect(err).toContain(`kiwi join ${code()} --as ${me}`);
  expect(mySeat()).toEqual(record);
});

test("a binding that names another harness is left alone", async () => {
  const record: Binding = { alias, as: me, harness: "claude", session: "someone-else", pid: process.pid, started: processStart(process.pid)!, at: Date.now() };
  setSeat(record);
  const { err } = await join(["--as", me, "join"]);
  expect(err).not.toContain("was made before Kiwi knew its harness");
  expect(mySeat()).toEqual(record);
});

test("a seat another session took while the join waited for the config lock is not upgraded", async () => {
  const lock = joinPath(agent, "config.lock");
  const gate = joinPath(shells, "go-recheck");
  mkdirSync(lock, { recursive: true });
  writeFileSync(joinPath(lock, "owner"), `${process.pid}:held`);
  const script = [
    "(async () => {",
    '  const { existsSync } = await import("node:fs");',
    "  const { upgradeLegacySeat } = await import(process.env.KIWI_SEATS);",
    "  while (!existsSync(process.env.KIWI_GATE)) await Bun.sleep(20);",
    "  const who = { harness: 'mcode', session: `mcode-pid-${process.pid}`, pid: process.pid };",
    "  console.log(JSON.stringify(upgradeLegacySeat(process.env.KIWI_FROM, process.env.KIWI_ALIAS, process.env.KIWI_AS, who, {})));",
    "})();",
  ].join("\n");
  const child = spawnOwned([process.execPath, "-e", script], {
    cwd: joinPath(import.meta.dir, ".."),
    env: { ...process.env, KIWI_HOME: agent, KIWI_SEATS: joinPath(import.meta.dir, "..", "src", "seats.ts"), KIWI_GATE: gate, KIWI_FROM: agent, KIWI_ALIAS: alias, KIWI_AS: me },
    stdout: "pipe",
    stderr: "pipe",
  });
  const record: Binding = { ...legacy("with-continuity"), alias, as: me, pid: child.pid, started: processStart(child.pid)!, at: Date.now() };
  rewriteConfig((c) => {
    const at = seatAt(c);
    c.bindings![at] = seatsAt(c, at).map((b) => (b.as === me ? record : b));
  });
  writeFileSync(gate, "");
  await Bun.sleep(1000);
  const taken: Binding = { ...record, harness: "claude", session: "someone-else", pid: process.ppid, started: processStart(process.ppid)! };
  rewriteConfig((c) => {
    const at = seatAt(c);
    c.bindings![at] = seatsAt(c, at).map((b) => (b.as === me ? taken : b));
  });
  rmSync(lock, { recursive: true, force: true });
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect(await child.exited, err).toBe(0);
  expect(out.trim()).toBe("null");
  expect(mySeat()).toEqual(taken);
});
