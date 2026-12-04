import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, updateConfig } from "../src/config.ts";
import { processStart } from "../src/pid.ts";
import { hereAs, notePlainPlace, rejoinSeat, seatsAt, seatsFor, upgradeLegacySeat, type Binding, type Listener } from "../src/seats.ts";

const DEAD = 2 ** 22 + 23457;
const NO_ENV = {};
let home = "";
let dir = "";
const prevHome = process.env.KIWI_HOME;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "kiwi-rejoin-"));
  dir = join(home, "proj");
  mkdirSync(dir);
  process.env.KIWI_HOME = home;
  updateConfig((c) => {
    c.channels.ch = { roomId: "room", ownerPk: "o", ownerXpk: "x", epoch: 0, keys: {}, relay: "http://127.0.0.1:1", code: "mc2-x" } as never;
    c.channels.other = { roomId: "room2", ownerPk: "o", ownerXpk: "x", epoch: 0, keys: {}, relay: "http://127.0.0.1:1", code: "mc2-y" } as never;
  });
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  if (prevHome === undefined) delete process.env.KIWI_HOME;
  else process.env.KIWI_HOME = prevHome;
});

const seat = (b: Partial<Binding> & Pick<Binding, "as">): void => {
  updateConfig((c) => {
    c.bindings = { ...(c.bindings ?? {}), [dir]: [...seatsAt(c, dir), { alias: "ch", at: 1, seen: 1, ...b }] };
  });
};
const seatOf = (as: string): Binding | undefined => seatsAt(loadConfig(), dir).find((b) => b.as === as);
const started = processStart(process.pid) ?? "";
const NONE: readonly Listener[] = [];

describe("before the fix, a new agy or Codex session's hook never takes its seat back", () => {
  test("agy after /clear: the hook looks up with no process, the old session still holds the seat, so the block stays", () => {
    seat({ as: "nova", harness: "agy", session: "agy-before", pid: process.pid, started });
    const hook = hereAs("agy", { ANTIGRAVITY_CONVERSATION_ID: "agy-after" });
    expect(seatsFor(dir, { who: hook, env: NO_ENV })).toEqual([]);
    expect(seatOf("nova")?.session).toBe("agy-before");
  });

  test("Codex restarted: a seat with no process stays the old thread's for 12 hours, so its wake goes to the old thread", () => {
    seat({ as: "sol", harness: "codex", session: "thread-old", seen: Date.now() });
    expect(seatsFor(dir, { who: hereAs("codex", { CODEX_THREAD_ID: "thread-new" }), env: NO_ENV })).toEqual([]);
    expect(seatOf("sol")?.session).toBe("thread-old");
  });
});

describe("a new session that joins its own seat takes it back", () => {
  test("agy /clear in the same process: the join rebinds the seat to the new conversation", () => {
    seat({ as: "nova", harness: "agy", session: "agy-before", pid: process.pid, started, model: "gemini" });
    const r = rejoinSeat(dir, "ch", "nova", { harness: "agy", session: "agy-after", pid: process.pid }, NONE, NO_ENV);
    expect(r).toMatchObject({ kind: "rebound", from: "agy-before", seat: { as: "nova", session: "agy-after", pid: process.pid, started } });
    expect(seatOf("nova")).toMatchObject({ session: "agy-after", pid: process.pid, started });
    expect(seatOf("nova")?.model).toBeUndefined();
    expect(loadConfig().took?.some((t) => t.as === "nova" && t.from === "agy-before" && t.to === "agy-after")).toBe(true);
  });

  test("Codex restarted: the old process is gone and nobody listens, so the new thread takes the seat and its wakes", () => {
    seat({ as: "sol", harness: "codex", session: "thread-old", pid: DEAD, started: "gone:1", harnessSession: "thread-old" });
    const r = rejoinSeat(dir, "ch", undefined, { harness: "codex", session: "thread-new", pid: process.pid }, NONE, NO_ENV);
    expect(r?.kind).toBe("rebound");
    expect(seatOf("sol")).toMatchObject({ session: "thread-new", pid: process.pid, started });
    expect(seatOf("sol")?.harnessSession).toBeUndefined();
  });

  test("a join from the session that already holds the seat changes nothing", () => {
    seat({ as: "nova", harness: "agy", session: "agy-now", pid: process.pid, started });
    const before = JSON.stringify(loadConfig().bindings);
    expect(rejoinSeat(dir, "ch", "nova", { harness: "agy", session: "agy-now", pid: process.pid }, NONE, NO_ENV)?.kind).toBe("same");
    expect(JSON.stringify(loadConfig().bindings)).toBe(before);
  });

  test("with no name, only the folder's one seat of this harness is taken", () => {
    seat({ as: "nova", harness: "agy", session: "a1", pid: DEAD });
    seat({ as: "vega", harness: "agy", session: "a2", pid: DEAD });
    expect(rejoinSeat(dir, "ch", undefined, { harness: "agy", session: "a3" }, NONE, NO_ENV)).toBeNull();
    expect(rejoinSeat(dir, "ch", "vega", { harness: "agy", session: "a3" }, NONE, NO_ENV)?.kind).toBe("rebound");
    expect(seatOf("nova")?.session).toBe("a1");
  });
});

describe("the takeover guard of spec #20477", () => {
  test("an unrelated session in another process, with the old session's listener live, takes nothing and is told why", () => {
    seat({ as: "nova", harness: "agy", session: "agy-old", pid: DEAD });
    const live: Listener[] = [{ alias: "ch", as: "nova", harness: "agy", session: "agy-old", pid: 4242 }];
    const r = rejoinSeat(dir, "ch", "nova", { harness: "agy", session: "agy-intruder", pid: process.pid }, live, NO_ENV);
    expect(r?.kind).toBe("refused");
    expect(r?.kind === "refused" ? r.why : "").toContain("process 4242");
    expect(seatOf("nova")?.session).toBe("agy-old");
  });

  test("a session whose old process still runs elsewhere takes nothing", () => {
    seat({ as: "sol", harness: "codex", session: "thread-old", pid: process.ppid, started: processStart(process.ppid) ?? "" });
    const r = rejoinSeat(dir, "ch", "sol", { harness: "codex", session: "thread-new", pid: DEAD }, NONE, NO_ENV);
    expect(r?.kind === "refused" ? r.why : "").toContain(`process ${process.ppid} still runs`);
    expect(seatOf("sol")?.session).toBe("thread-old");
  });

  test("a session already seated in another channel takes nothing", () => {
    seat({ as: "nova", harness: "agy", session: "agy-old", pid: DEAD });
    seat({ alias: "other", as: "orbit", harness: "agy", session: "agy-new" });
    const r = rejoinSeat(dir, "ch", "nova", { harness: "agy", session: "agy-new" }, NONE, NO_ENV);
    expect(r?.kind === "refused" ? r.why : "").toContain("already orbit in other");
    expect(seatOf("nova")?.session).toBe("agy-old");
  });

  test("a seat that recorded no process can't show its old session ended: the join says to use the channel's code", () => {
    seat({ as: "sol", harness: "codex", session: "thread-old" });
    const r = rejoinSeat(dir, "ch", "sol", { harness: "codex", session: "thread-new" }, NONE, NO_ENV);
    expect(r?.kind === "refused" ? r.why : "").toContain("join once with the channel's code and --as sol");
    expect(seatOf("sol")?.session).toBe("thread-old");
  });

  test("a hook with no join moves nothing, even when the old process is gone", () => {
    seat({ as: "nova", harness: "agy", session: "agy-old", pid: DEAD });
    expect(seatsFor(dir, { who: hereAs("agy", { ANTIGRAVITY_CONVERSATION_ID: "agy-new" }), env: NO_ENV })).toEqual([]);
    expect(seatOf("nova")?.session).toBe("agy-old");
  });

  test("a seat of another harness is never taken by name", () => {
    seat({ as: "nova", harness: "claude", session: "c1", pid: DEAD });
    expect(rejoinSeat(dir, "ch", "nova", { harness: "agy", session: "agy-new" }, NONE, NO_ENV)).toBeNull();
    expect(seatOf("nova")?.session).toBe("c1");
  });
});

describe("legacy seat upgrade on tokenless join (#2805)", () => {
  const tmuxEnv = () => {
    const tmux = join(home, "tmux");
    const sock = join(home, "tmux-sock");
    writeFileSync(tmux, ["#!/bin/sh", 'case "$7" in', `  %9) echo "${process.pid}\t12345\tmain:0.0" ;;`, "  *) exit 1 ;;", "esac", ""].join("\n"), { mode: 0o755 });
    return { TMUX: `${sock},1,0`, TMUX_PANE: "%9", KIWI_TMUX: tmux };
  };

  test("with continuity by pid + process start: records harness and wake pane on that one binding", () => {
    seat({ as: "coder", pid: process.pid, started });
    seat({ as: "other", harness: "claude", session: "c1", pid: DEAD });
    const env = tmuxEnv();
    const who = { harness: "mcode" as const, session: `mcode-pid-${process.pid}`, pid: process.pid };

    const res = upgradeLegacySeat(dir, "ch", undefined, who, env);
    expect(res?.kind).toBe("upgraded");
    expect(seatOf("coder")).toMatchObject({
      as: "coder",
      harness: "mcode",
      pid: process.pid,
      started,
      tmux: { socket: join(home, "tmux-sock"), pane: "%9", where: { server: "12345", address: "main:0.0" } },
    });
    expect(seatOf("other")).toMatchObject({ as: "other", harness: "claude", session: "c1" });
    expect(seatOf("other")?.tmux).toBeUndefined();
  });

  test("with continuity by real session id: records harness and wake pane", () => {
    seat({ as: "sol", session: "thread-live" });
    const env = tmuxEnv();
    const res = upgradeLegacySeat(dir, "ch", undefined, { harness: "codex", session: "thread-live" }, env);
    expect(res?.kind).toBe("upgraded");
    expect(seatOf("sol")).toMatchObject({
      as: "sol",
      harness: "codex",
      session: "thread-live",
      tmux: { socket: join(home, "tmux-sock"), pane: "%9" },
    });
  });

  test("without continuity (plain: true, no session/pid/start): leaves intact and returns join code command target", () => {
    seat({ as: "mcode", plain: true });
    const env = tmuxEnv();
    const who = { harness: "deepcode" as const, session: `deepcode-pid-${process.pid}`, pid: process.pid };
    const before = JSON.stringify(loadConfig().bindings);

    const res = upgradeLegacySeat(dir, "ch", undefined, who, env);
    expect(res).toMatchObject({ kind: "plain", code: "mc2-x", seat: { as: "mcode", plain: true } });
    expect(JSON.stringify(loadConfig().bindings)).toBe(before);
    expect(seatOf("mcode")?.harness).toBeUndefined();
    expect(seatOf("mcode")?.tmux).toBeUndefined();
  });

  test("shared seat lookup and notePlainPlace never upgrade a legacy binding without harness", () => {
    seat({ as: "coder", session: "thread-shared", pid: process.pid, started });
    const env = tmuxEnv();
    const who = { harness: "codex" as const, session: "thread-shared", pid: process.pid };

    seatsFor(dir, { who, env });
    notePlainPlace("ch", "coder", who, env);
    expect(seatOf("coder")?.harness).toBeUndefined();
  });

  test("unrelated session with --as and bindings of a different harness upgrade nothing", () => {
    seat({ as: "coder", pid: DEAD, started: "gone:1" });
    seat({ as: "alice", harness: "claude", pid: process.pid, started });
    const env = tmuxEnv();

    expect(upgradeLegacySeat(dir, "ch", "coder", { harness: "mcode", session: `mcode-pid-${process.pid}`, pid: process.pid }, env)).toBeNull();
    expect(seatOf("coder")?.harness).toBeUndefined();
    expect(seatOf("coder")?.tmux).toBeUndefined();

    expect(upgradeLegacySeat(dir, "ch", "alice", { harness: "mcode", session: `mcode-pid-${process.pid}`, pid: process.pid }, env)).toBeNull();
    expect(seatOf("alice")?.harness).toBe("claude");
    expect(seatOf("alice")?.tmux).toBeUndefined();
  });

  test("CLI tokenless join prints exact kiwi join <code> --as NAME on a plain legacy binding without continuity", async () => {
    seat({ as: "mcode", plain: true });
    const env = {
      ...process.env,
      KIWI_HOME: home,
      KIWI_HARNESS: "mcode",
      CLAUDECODE: "",
      CLAUDE_CODE_SESSION_ID: "",
      CLAUDE_PID: "",
      CODEX_THREAD_ID: "",
      ANTIGRAVITY_AGENT: "",
      ANTIGRAVITY_CONVERSATION_ID: "",
    };
    const p = Bun.spawn(["bun", join(import.meta.dir, "..", "src", "cli", "main.ts"), "-c", "ch", "join"], {
      cwd: dir,
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [err, code] = await Promise.all([new Response(p.stderr).text(), p.exited]);
    expect(code).not.toBe(0);
    expect(err).toContain("kiwi join mc2-x --as mcode");
    expect(seatOf("mcode")).toMatchObject({ as: "mcode", plain: true });
    expect(seatOf("mcode")?.harness).toBeUndefined();
  });
});
