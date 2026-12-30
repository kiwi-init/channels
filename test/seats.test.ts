// Seats: which agent a command or hook acts for, with no -c/--as. Several agents can work from one
// checkout; a session finds its own seat, a restart takes its old one back, and a second live agent
// never acts as the first.
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProcessTree } from "../src/ancestry.ts";
import { loadConfig, updateConfig, wipeChannel } from "../src/config.ts";
import { freeAgentName } from "@kiwi/core/membership.ts";
import { keyOf, newSeatToken, SEAT_TOKEN, UP_LAUNCH } from "../src/hold.ts";
import { processStart } from "../src/pid.ts";
import { unservedText } from "../src/hooks/taken.ts";
import {
  type Listener,
  baseName,
  bindDirectory,
  bindingFor,
  canonicalHarness,
  claimTaken,
  forgetDeparted,
  here,
  hereAs,
  legacyRejoins,
  offerOnce,
  ownSeatsUnserved,
  paneOwnerGone,
  processGone,
  processRunning,
  provenSeat,
  shellKey,
  sameHarness,
  seatsAt,
  seatsFor,
  seatsHeldAnywhere,
  sessionNeighbours,
  upgradeLegacySeat,
  type Binding,
} from "../src/seats.ts";

let home = "";
let dir = "";
const prevHome = process.env.KIWI_HOME;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "kiwi-seats-"));
  dir = join(home, "proj");
  mkdirSync(dir);
  process.env.KIWI_HOME = home;
  // Seats only count for channels this machine knows.
  updateConfig((c) => {
    c.channels.ch = { roomId: "room", ownerPk: "o", ownerXpk: "x", epoch: 0, keys: {}, relay: "http://127.0.0.1:1", code: "mc2-x" } as never;
    c.channels.other = { roomId: "room2", ownerPk: "o", ownerXpk: "x", epoch: 0, keys: {}, relay: "http://127.0.0.1:1", code: "mc2-y" } as never;
  });
});

afterEach(() => {
  if (prevHome === undefined) delete process.env.KIWI_HOME;
  else process.env.KIWI_HOME = prevHome;
  rmSync(home, { recursive: true, force: true });
});

/** A pid that isn't running: a session that's gone. */
const DEAD = 2 ** 22 + 12345;
const NO_TREE: ProcessTree = { lookup: () => null };

test("what each harness says about itself", () => {
  expect(here({ CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "s1", CLAUDE_PID: "42" })).toEqual({ harness: "claude", session: "s1", pid: 42 });
  expect(here({ CODEX_THREAD_ID: "t1" })).toEqual({ harness: "codex", session: "t1" });
  expect(here({ GROK_SESSION_ID: "g1" })).toEqual({ harness: "grok", session: "g1" });
  expect(here({ CLAUDECODE: "1", GROK_SESSION_ID: "g1" })).toEqual({ harness: "grok", session: "g1" });
  expect(here({ GEMINI_CLI: "1" }, NO_TREE)).toEqual({ harness: "gemini" });
  expect(here({ CURSOR_AGENT: "1" })).toEqual({ harness: "cursor" });
  expect(here({ CURSOR_AGENT: "1", CURSOR_CONVERSATION_ID: "chat-1" })).toEqual({ harness: "cursor", session: "chat-1" });
  expect(here({}, {}, "grok-bot-vm-53703001")).toEqual({ harness: "grok-bot" });
  expect(here({ KIWI_HARNESS: "grok-bot" }, {}, "a-mac")).toEqual({ harness: "grok-bot" });
  expect(here({ CODEX_THREAD_ID: "t1" }, {}, "grok-bot-vm-1")).toEqual({ harness: "codex", session: "t1" });
  expect(here({ CURSOR_AGENT: "1", CURSOR_CONVERSATION_ID: "c1" }, {}, "grok-bot-vm-1")).toEqual({ harness: "grok-bot" });
  expect(here({ CURSOR_AGENT: "1", KIWI_HARNESS: "grok-bot" }, {}, "a-mac")).toEqual({ harness: "grok-bot" });
  expect(here({ CURSOR_AGENT: "1", CURSOR_CONVERSATION_ID: "c1" }, {}, "a-mac")).toEqual({ harness: "cursor", session: "c1" });
  expect(here({}, {}, "a-mac")).toEqual({});
  expect(canonicalHarness("grokbot")).toBe("grok-bot");
  expect(here({})).toEqual({});
  expect(baseName(here({ CLAUDECODE: "1" }))).toBe("claude");
  expect(baseName(here({ CLAUDECODE: "1", GROK_SESSION_ID: "g1" }))).toBe("grok");
  expect(baseName({})).toBe("agent");
  expect(canonicalHarness("claude")).toBe("claude-code");
  expect(canonicalHarness("claude-code")).toBe("claude-code");
  expect(canonicalHarness("grok")).toBe("grok");
  expect(sameHarness("claude", "claude-code")).toBe(true);
  expect(sameHarness("claude-code", "claude")).toBe(true);
  expect(sameHarness("claude", "grok")).toBe(false);
  expect(canonicalHarness("kimi")).toBe("kimi-code");
  expect(canonicalHarness("mimo")).toBe("mimocode");
  expect(canonicalHarness("agy")).toBe("antigravity");
  expect(sameHarness("agy", "antigravity")).toBe(true);
});

test("a hook that names its harness is that harness's, whatever the session that started it left in the environment", () => {
  const nested = { CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "s1", CLAUDE_PID: String(process.pid), CODEX_THREAD_ID: "t1", GROK_SESSION_ID: "g1" };
  expect(hereAs("codex", nested)).toEqual({ harness: "codex", session: "t1" });
  expect(hereAs("grok", nested)).toEqual({ harness: "grok", session: "g1" });
  expect(hereAs("gemini", nested, NO_TREE)).toEqual({ harness: "gemini" });
  expect(hereAs(undefined, nested)).toEqual(here(nested));
  bindDirectory(dir, { alias: "ch", as: "claude-seat", harness: "claude", session: "s1", pid: process.pid });
  expect(seatsFor(dir, { who: hereAs("codex", nested) })).toEqual([]);
  expect(seatsHeldAnywhere(hereAs("codex", nested))).toEqual([]);
  expect(seatsAt(loadConfig(), dir).map((b) => b.session)).toEqual(["s1"]);
});

test("a named harness with no session never takes a folder's only seat from another harness or a live session", () => {
  const parent = { CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "parent", CLAUDE_PID: String(process.pid) };
  bindDirectory(dir, { alias: "ch", as: "parent-seat", harness: "claude", session: "parent", pid: process.pid });
  expect(hereAs("codex", parent)).toEqual({ harness: "codex" });
  expect(seatsFor(dir, { who: hereAs("codex", parent), claim: false })).toEqual([]);
  expect(seatsFor(dir, { who: hereAs("grok", parent), claim: false })).toEqual([]);
  expect(seatsFor(dir, { who: hereAs("gemini", parent, NO_TREE), claim: false })).toEqual([]);
  expect(seatsFor(dir, { who: {}, claim: false }).map((b) => b.as)).toEqual(["parent-seat"]);

  const other = join(home, "other");
  mkdirSync(other);
  bindDirectory(other, { alias: "ch", as: "live-codex", harness: "codex", session: "t1" });
  expect(seatsFor(other, { who: hereAs("codex", {}), claim: false })).toEqual([]);

  const gem = join(home, "gem");
  mkdirSync(gem);
  bindDirectory(gem, { alias: "ch", as: "gemini", harness: "gemini" });
  expect(seatsFor(gem, { who: hereAs("gemini", parent, NO_TREE), claim: false }).map((b) => b.as)).toEqual(["gemini"]);
});

test("Gemini: its own process holds the seat, so a second live Gemini in the checkout is someone else, and a new one never takes a gone one's seat by guessing", () => {
  const tree = (...names: string[]): ProcessTree => ({
    from: 50,
    lookup: (pid) => {
      const name = names[50 - pid];
      return name ? { ppid: pid - 1, name } : null;
    },
  });
  const first = here({ GEMINI_CLI: "1" }, tree("bash", "node", "node", "zsh"));
  expect(first).toEqual({ harness: "gemini", session: "gemini-pid-49", pid: 49 });
  expect(hereAs("gemini", {}, tree("sh", "gemini"))).toEqual({ harness: "gemini", session: "gemini-pid-49", pid: 49 });
  expect(here({ GEMINI_CLI: "1" }, tree("bash", "claude", "node"))).toEqual({ harness: "gemini" });

  const live = { harness: "gemini" as const, session: `gemini-pid-${process.pid}`, pid: process.pid };
  bindDirectory(dir, { alias: "ch", as: "gem-one", ...live });
  const second = { harness: "gemini" as const, session: "gemini-pid-777", pid: 777 };
  expect(seatsFor(dir, { who: second, claim: false })).toEqual([]);
  expect(bindingFor(dir, { who: live })?.as).toBe("gem-one");

  bindDirectory(dir, { alias: "ch", as: "gem-gone", harness: "gemini", session: `gemini-pid-${DEAD}`, pid: DEAD });
  expect(seatsFor(dir, { who: second })).toEqual([]);
  expect(seatsAt(loadConfig(), dir).find((b) => b.as === "gem-gone")).toMatchObject({ session: `gemini-pid-${DEAD}`, pid: DEAD });
});

test("MiMoCode and Kimi Code: the harness's own process holds the seat, over the CLAUDECODE they pass through", () => {
  const chain = (...names: string[]) => {
    const procs = new Map(names.map((name, i) => [100 - i, { ppid: i === names.length - 1 ? 1 : 99 - i, name }]));
    return { from: 100, lookup: (pid: number) => procs.get(pid) ?? null };
  };
  expect(here({ MIMOCODE: "1", MIMOCODE_PID: "99", CLAUDECODE: "1" }, chain("zsh", "mimo", "claude"))).toEqual({ harness: "mimo", session: "mimo-pid-99", pid: 99 });
  expect(here({ MIMOCODE: "1" })).toEqual({ harness: "mimo" });
  expect(here({ MIMOCODE: "1", MIMOCODE_PID: "99", MIMOCODE_SESSION_ID: "ses_root" }, chain("zsh", "mimo"))).toEqual({ harness: "mimo", session: "ses_root", pid: 99 });
  expect(here({ MIMOCODE: "1", MIMOCODE_SESSION_ID: "ses_root" })).toEqual({ harness: "mimo", session: "ses_root" });
  expect(here({ TERM: "dumb", NO_COLOR: "1", CLAUDECODE: "1" }, chain("zsh", "kimi-code", "claude"))).toEqual({ harness: "kimi", session: "kimi-pid-99", pid: 99 });
  expect(here({ CLAUDECODE: "1" }, chain("zsh", "kimi-code"))).toEqual({ harness: "claude" });
  expect(here({ TERM: "dumb", NO_COLOR: "1" }, chain("zsh", "bash"))).toEqual({});
  expect(baseName(here({ MIMOCODE: "1", MIMOCODE_PID: "99" }, chain("zsh", "mimo")))).toBe("mimo");
});

test("ZCode: its own process holds the seat, over the Claude markers it passes through, unless a harness runs nearer", () => {
  const chain = (...names: string[]) => {
    const procs = new Map(names.map((name, i) => [100 - i, { ppid: i === names.length - 1 ? 1 : 99 - i, name }]));
    return { from: 100, lookup: (pid: number) => procs.get(pid) ?? null };
  };
  const zcode = { ZCODE_RUNTIME_ENV: "production" };
  expect(here(zcode, chain("zsh", "zcode-cli", "fnm"))).toEqual({ harness: "zcode", session: "zcode-pid-99", pid: 99 });
  expect(here({ ...zcode, CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "c1" }, chain("zsh", "zcode-cli", "claude"))).toEqual({ harness: "zcode", session: "zcode-pid-99", pid: 99 });
  expect(here({ ...zcode, CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "c1" }, chain("zsh", "claude", "zcode-cli"))).toEqual({ harness: "claude", session: "c1" });
  expect(here({}, chain("zsh", "zcode-cli"))).toEqual({});
  expect(baseName(here(zcode, chain("zsh", "zcode-cli")))).toBe("zcode");
});

test("Antigravity CLI: its conversation holds the seat, over the Claude markers it passes through, unless a harness runs nearer", () => {
  const chain = (...names: string[]) => {
    const procs = new Map(names.map((name, i) => [100 - i, { ppid: i === names.length - 1 ? 1 : 99 - i, name }]));
    return { from: 100, lookup: (pid: number) => procs.get(pid) ?? null };
  };
  const agy = { ANTIGRAVITY_AGENT: "1", ANTIGRAVITY_CONVERSATION_ID: "conv-1" };
  expect(here(agy, chain("sh", "agy", "zsh"))).toEqual({ harness: "agy", session: "conv-1", pid: 99 });
  expect(here({ ...agy, CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "c1" }, chain("sh", "agy", "claude"))).toEqual({ harness: "agy", session: "conv-1", pid: 99 });
  expect(here({ ...agy, CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "c1" }, chain("sh", "claude", "agy"))).toEqual({ harness: "claude", session: "c1" });
  expect(here(agy, { from: 100, lookup: () => null })).toEqual({ harness: "agy", session: "conv-1" });
  expect(here({ ANTIGRAVITY_AGENT: "1" }, chain("sh", "agy"))).toEqual({});
  expect(baseName(here(agy, chain("sh", "agy")))).toBe("agy");
});

test("Pi: its marker names the harness; its extension's process and session hold the seat, unless a harness runs nearer", () => {
  const chain = (...names: string[]) => {
    const procs = new Map(names.map((name, i) => [100 - i, { ppid: i === names.length - 1 ? 1 : 99 - i, name }]));
    return { from: 100, lookup: (pid: number) => procs.get(pid) ?? null };
  };
  expect(here({ PI_CODING_AGENT: "true" })).toEqual({ harness: "pi" });
  expect(here({ PI_CODING_AGENT: "true", CLAUDECODE: "1" })).toEqual({ harness: "claude" });
  expect(here({ PI_CODING_AGENT: "1" })).toEqual({});
  expect(here({ PI_CODING_AGENT: "true", KIWI_PI_PID: "99", KIWI_PI_SESSION: "pi-s1", CLAUDECODE: "1" }, chain("zsh", "node", "claude"))).toEqual({ harness: "pi", session: "pi-s1", pid: 99 });
  expect(here({ PI_CODING_AGENT: "true", KIWI_PI_PID: "97", KIWI_PI_SESSION: "pi-s1", CLAUDECODE: "1" }, chain("zsh", "claude", "bash", "node"))).toEqual({ harness: "claude" });
  expect(here({ PI_CODING_AGENT: "true", KIWI_PI_PID: "98", MIMOCODE: "1", MIMOCODE_PID: "96" }, chain("zsh", "node", "bash", "mimo"))).toEqual({ harness: "pi", pid: 98 });
  expect(baseName(here({ PI_CODING_AGENT: "true" }))).toBe("pi");
  expect(canonicalHarness("pi")).toBe("pi");
});

test("Deep Code: declared by KIWI_HARNESS or --harness, or found as a deepcode process above the command; its process holds the seat", () => {
  const chain = (...procs: (readonly [string, readonly string[]])[]) => {
    const tree = new Map(procs.map(([name, argv], i) => [100 - i, { ppid: i === procs.length - 1 ? 1 : 99 - i, name, argv }]));
    return { from: 100, lookup: (pid: number) => tree.get(pid) ?? null, args: (pid: number) => tree.get(pid)?.argv ?? null };
  };
  const zsh = ["zsh", ["/bin/zsh", "-c", "kiwi send hi"]] as const;
  const deepcode = ["node-MainThread", ["node", "/home/u/.local/bin/deepcode"]] as const;
  const direct = ["deepcode", ["/usr/local/bin/deepcode", "--resume"]] as const;
  const tmux = ["tmux: server", ["tmux"]] as const;
  expect(here({}, chain(zsh, deepcode, tmux))).toEqual({ harness: "deepcode", session: "deepcode-pid-99", pid: 99 });
  expect(here({}, chain(zsh, direct))).toEqual({ harness: "deepcode", session: "deepcode-pid-99", pid: 99 });
  expect(here({}, chain(zsh, ["node", ["node", "/srv/app/deepcode-notes.js"]], tmux))).toEqual({});
  expect(here({}, chain(zsh, ["claude", ["claude"]], deepcode))).toEqual({});
  expect(here({ CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "c1" }, chain(zsh, deepcode))).toEqual({ harness: "claude", session: "c1" });
  expect(here({ KIWI_HARNESS: "deepcode" }, chain(zsh, tmux))).toEqual({ harness: "deepcode" });
  expect(here({ KIWI_HARNESS: " DeepCode " }, chain(zsh, deepcode))).toEqual({ harness: "deepcode", session: "deepcode-pid-99", pid: 99 });
  expect(hereAs("deepcode", {}, chain(zsh, tmux))).toEqual({ harness: "deepcode" });
  expect(hereAs("deepcode", {}, chain(zsh, deepcode))).toEqual({ harness: "deepcode", session: "deepcode-pid-99", pid: 99 });
  expect(here({}, chain(zsh, tmux))).toEqual({});
  expect(here({}, { from: 100, lookup: (pid: number) => (pid === 100 ? { ppid: 99, name: "zsh" } : { ppid: 1, name: "node-MainThread" }) })).toEqual({});
  expect(baseName(here({ KIWI_HARNESS: "deepcode" }, chain(zsh)))).toBe("deepcode");
});

test("MiniMax Code: its own process holds the seat, over the Claude markers it passes through, unless a harness runs nearer", () => {
  const chain = (...names: string[]) => {
    const procs = new Map(names.map((name, i) => [100 - i, { ppid: i === names.length - 1 ? 1 : 99 - i, name }]));
    return { from: 100, lookup: (pid: number) => procs.get(pid) ?? null };
  };
  expect(here({}, chain("zsh", "minimax-code", "tmux: server"))).toEqual({ harness: "mcode", session: "mcode-pid-99", pid: 99 });
  expect(here({}, chain("zsh", "mcode"))).toEqual({ harness: "mcode", session: "mcode-pid-99", pid: 99 });
  expect(here({ CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "c1" }, chain("zsh", "minimax-code", "claude"))).toEqual({ harness: "mcode", session: "mcode-pid-99", pid: 99 });
  expect(here({ CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "c1" }, chain("zsh", "claude", "minimax-code"))).toEqual({ harness: "claude", session: "c1" });
  expect(here({}, chain("zsh", "mcode-notes"))).toEqual({});
  expect(here({ KIWI_HARNESS: "mcode" }, chain("zsh", "tmux: server"))).toEqual({ harness: "mcode" });
  expect(here({ KIWI_HARNESS: "minimax-code" }, chain("zsh", "tmux: server"))).toEqual({ harness: "mcode" });
  expect(hereAs("mcode", {}, chain("zsh", "minimax-code"))).toEqual({ harness: "mcode", session: "mcode-pid-99", pid: 99 });
  expect(baseName(here({}, chain("zsh", "minimax-code")))).toBe("mcode");
  expect(canonicalHarness("mcode")).toBe("minimax-code");
  expect(sameHarness("mcode", "minimax-code")).toBe(true);
});

test("the nearest harness process decides when one harness runs inside another", () => {
  const chain = (...names: string[]) => {
    const procs = new Map(names.map((name, i) => [100 - i, { ppid: i === names.length - 1 ? 1 : 99 - i, name }]));
    return { from: 100, lookup: (pid: number) => procs.get(pid) ?? null };
  };
  expect(here({ TERM: "dumb", NO_COLOR: "1", CODEX_THREAD_ID: "codex-child" }, chain("zsh", "codex", "kimi-code"))).toEqual({ harness: "codex", session: "codex-child", pid: 99 });
  expect(here({ GROK_SESSION_ID: "parent-grok", MIMOCODE: "1", MIMOCODE_PID: "50" }, chain("zsh", "bun", "grok"))).toEqual({ harness: "grok", session: "parent-grok" });
  expect(here({ GROK_SESSION_ID: "parent-grok", MIMOCODE: "1", MIMOCODE_PID: "98" }, chain("zsh", "mimo-worker", "mimo", "grok"))).toEqual({ harness: "mimo", session: "mimo-pid-98", pid: 98 });
  expect(here({ GROK_SESSION_ID: "child-grok", MIMOCODE: "1", MIMOCODE_PID: "98" }, chain("zsh", "grok", "mimo"))).toEqual({ harness: "grok", session: "child-grok" });
  expect(here({ GROK_SESSION_ID: "g", MIMOCODE: "1" })).toEqual({ harness: "grok", session: "g" });
});

test("a second agent never replaces the first one's seat, whether or not kiwi can tell what runs them (#20527)", () => {
  bindDirectory(dir, { alias: "ch", as: "agent", plain: true });
  bindDirectory(dir, { alias: "ch", as: "glm", plain: true });
  expect(seatsAt(loadConfig(), dir).map((b) => b.as)).toEqual(["agent", "glm"]);
  bindDirectory(dir, { alias: "ch", as: "gemini", harness: "gemini" });
  bindDirectory(dir, { alias: "ch", as: "gemini-2", harness: "gemini" });
  expect(seatsAt(loadConfig(), dir).map((b) => b.as)).toEqual(["agent", "glm", "gemini", "gemini-2"]);
});

test("a session finds its own seat; a second live session in the same checkout finds none", () => {
  bindDirectory(dir, { alias: "ch", as: "claude", harness: "claude", session: "s1", pid: process.pid });
  expect(bindingFor(join(dir, "src"), { who: { harness: "claude", session: "s1", pid: process.pid } })?.as).toBe("claude");
  // Another Claude Code session, while the first one's process lives: not its seat.
  expect(bindingFor(dir, { who: { harness: "claude", session: "s2", pid: process.pid + 1 } })).toBeNull();
});

test("a gone session's seat goes only to the same agent: its process under a new session, or a launch naming it", () => {
  bindDirectory(dir, { alias: "ch", as: "claude", harness: "claude", session: "old", pid: DEAD });
  const passed: string[] = [];
  expect(bindingFor(dir, { who: { harness: "claude", session: "new", pid: process.pid }, passed: (b) => void passed.push(b.as) })).toBeNull();
  expect(passed).toEqual(["claude"]);
  expect(seatsAt(loadConfig(), dir)[0]).toMatchObject({ session: "old", pid: DEAD });

  bindDirectory(dir, { alias: "ch", as: "claude", harness: "claude", session: "old", pid: process.pid, started: "Mon Jan  1 00:00:00 2001" });
  expect(bindingFor(dir, { who: { harness: "claude", session: "reused-pid", pid: process.pid } })).toBeNull();
  bindDirectory(dir, { alias: "ch", as: "claude", harness: "claude", session: "old", pid: process.pid });
  expect(bindingFor(dir, { who: { harness: "claude", session: "cleared", pid: process.pid } })?.as).toBe("claude");
  expect(seatsAt(loadConfig(), dir)[0]).toMatchObject({ session: "cleared", pid: process.pid });

  const token = newSeatToken();
  bindDirectory(dir, { alias: "ch", as: "claude", harness: "claude", session: "old", pid: DEAD, upKey: keyOf(token) });
  const launch = { [SEAT_TOKEN]: token, [UP_LAUNCH]: "1" };
  expect(bindingFor(dir, { who: { harness: "claude", session: "launched", pid: process.pid }, env: launch })?.as).toBe("claude");
  expect(seatsAt(loadConfig(), dir)[0]).toMatchObject({ session: "launched", pid: process.pid });
  // Another harness never takes a Claude seat.
  bindDirectory(dir, { alias: "ch", as: "claude", harness: "claude", session: "x", pid: DEAD });
  expect(bindingFor(dir, { who: { harness: "codex", session: "t1" } })).toBeNull();
});

describe("after /clear the agent keeps its seat (#22013)", () => {
  const cleared = { harness: "claude" as const, session: "after-clear", pid: process.pid };
  const deadSeats = () => {
    bindDirectory(dir, { alias: "ch", as: "gone-1", harness: "claude", session: "g1", pid: DEAD });
    bindDirectory(dir, { alias: "ch", as: "gone-2", harness: "claude", session: "g2", pid: DEAD });
  };

  test("the same process with a new session id takes its seat by pid and process start, whatever dead seats the folder holds", () => {
    deadSeats();
    bindDirectory(dir, { alias: "ch", as: "me", harness: "claude", session: "before-clear", pid: process.pid });
    expect(seatsFor(dir, { who: cleared, proven: true }).map((b) => `${b.as}:${b.session}`)).toEqual(["me:after-clear"]);
    expect(seatsAt(loadConfig(), dir).find((b) => b.as === "me")).toMatchObject({ session: "after-clear", pid: process.pid });
    expect(
      seatsAt(loadConfig(), dir)
        .filter((b) => b.as.startsWith("gone-"))
        .map((b) => b.session),
    ).toEqual(["g1", "g2"]);
    expect(seatsFor(dir, { who: cleared, proven: true }).map((b) => `${b.as}:${b.session}`)).toEqual(["me:after-clear"]);
  });

  test("only a claiming path takes the seat back by its process: a read neither finds nor moves it (#2688)", () => {
    deadSeats();
    bindDirectory(dir, { alias: "ch", as: "me", harness: "claude", session: "before-clear", pid: process.pid });
    const before = structuredClone(loadConfig().bindings);
    expect(seatsFor(dir, { who: cleared, claim: false })).toEqual([]);
    expect(seatsFor(dir, { who: cleared, claim: "own" })).toEqual([]);
    expect(loadConfig().bindings).toEqual(before);
    expect(loadConfig().taken).toBeUndefined();
  });

  test("a session that already holds a seat never takes another seat by its process (#2688)", () => {
    deadSeats();
    bindDirectory(dir, { alias: "ch", as: "me", harness: "claude", session: "before-clear", pid: process.pid });
    bindDirectory(join(home, "elsewhere"), { alias: "other", as: "seated", harness: "claude", session: "after-clear", pid: process.pid });
    expect(seatsFor(dir, { who: cleared, alias: "ch", proven: true })).toEqual([]);
    expect(seatsAt(loadConfig(), dir).find((b) => b.as === "me")?.session).toBe("before-clear");
  });

  test("a different process with a new session id and no proof takes nothing (#20477)", () => {
    deadSeats();
    bindDirectory(dir, { alias: "ch", as: "me", harness: "claude", session: "before-clear", pid: process.pid, started: "Mon Jan  1 00:00:00 2001" });
    expect(seatsFor(dir, { who: cleared, proven: true })).toEqual([]);
    bindDirectory(dir, { alias: "ch", as: "me", harness: "claude", session: "before-clear", pid: process.pid });
    expect(seatsFor(dir, { who: { harness: "claude", session: "stranger", pid: process.ppid }, proven: true })).toEqual([]);
    expect(seatsAt(loadConfig(), dir).find((b) => b.as === "me")?.session).toBe("before-clear");
  });

  test("a seat its process holds but this session can't hear is named with the reason, and a served one isn't", () => {
    bindDirectory(dir, { alias: "ch", as: "me", harness: "claude", session: "before-clear", pid: process.pid });
    bindDirectory(dir, { alias: "other", as: "held", harness: "claude", session: "before-clear", pid: process.pid });
    updateConfig((c) => {
      const seats = seatsAt(c, dir);
      const held = seats.find((b) => b.as === "held");
      if (held) held.hold = { key: keyOf("another start"), at: Date.now() };
      c.bindings![dir] = seats;
    });
    bindDirectory(join(home, "elsewhere"), { alias: "left-channel", as: "orphan", harness: "claude", session: "before-clear", pid: process.pid });
    const unserved = ownSeatsUnserved(cleared, [{ alias: "ch", as: "me" }]);
    expect(unserved).toEqual([
      { alias: "other", as: "held", why: "another start holds the seat (its loop or kiwi up)" },
      { alias: "left-channel", as: "orphan", why: "this computer no longer has that channel" },
    ]);
    expect(unservedText(unserved)).toContain("this process holds the seat held in other, but this session doesn't hear it: another start holds the seat");
    expect(unservedText([])).toBeNull();
    expect(ownSeatsUnserved({ harness: "claude", session: "x", pid: process.ppid }, [])).toEqual([]);
  });

  test("a seat of a member who left or was removed is dropped, so the free-seat pick no longer counts it", () => {
    bindDirectory(dir, { alias: "ch", as: "left-1", harness: "claude", session: "l1", pid: DEAD });
    bindDirectory(dir, { alias: "ch", as: "left-2", harness: "claude", session: "l2", pid: DEAD });
    bindDirectory(dir, { alias: "ch", as: "still-here", harness: "claude", session: "s1", pid: DEAD });
    bindDirectory(dir, { alias: "other", as: "left-1", harness: "claude", session: "o1", pid: DEAD });
    const fresh = { harness: "claude" as const, session: "fresh", pid: process.pid };
    const passed: string[] = [];
    expect(seatsFor(dir, { who: fresh, passed: (b) => void passed.push(b.as) })).toEqual([]);
    expect(passed).toEqual([]);
    forgetDeparted("ch", [
      { name: "left-1", active: false },
      { name: "left-2", active: false },
      { name: "still-here", active: true },
    ]);
    expect(
      seatsAt(loadConfig(), dir)
        .map((b) => `${b.as}@${b.alias}`)
        .sort(),
    ).toEqual(["left-1@other", "still-here@ch"]);
    expect(seatsFor(dir, { who: fresh, alias: "ch", passed: (b) => void passed.push(b.as) })).toEqual([]);
    expect(passed).toEqual(["still-here"]);
  });
});

test("the same process under a new session on another model never takes the seat, one on the same or an unknown model does", () => {
  bindDirectory(dir, { alias: "ch", as: "claude", harness: "claude", session: "old", pid: process.pid, model: "claude-opus-5-5" });
  expect(bindingFor(dir, { who: { harness: "claude", session: "sonnet", pid: process.pid, model: "claude-sonnet-5-5" } })).toBeNull();
  expect(seatsAt(loadConfig(), dir)[0]).toMatchObject({ session: "old", model: "claude-opus-5-5" });
  expect(bindingFor(dir, { who: { harness: "claude", session: "opus", pid: process.pid, model: "Claude-Opus-5-5[1m]" } })?.as).toBe("claude");
  expect(seatsAt(loadConfig(), dir)[0]).toMatchObject({ session: "opus", model: "Claude-Opus-5-5[1m]" });
  bindDirectory(dir, { alias: "ch", as: "claude", harness: "claude", session: "gone", pid: process.pid, model: "claude-opus-5-5" });
  expect(bindingFor(dir, { who: { harness: "claude", session: "unknown", pid: process.pid } })?.as).toBe("claude");
  expect(seatsAt(loadConfig(), dir)[0]?.model).toBeUndefined();
  bindDirectory(dir, { alias: "ch", as: "claude", harness: "claude", session: "gone-2", pid: process.pid });
  expect(bindingFor(dir, { who: { harness: "claude", session: "any", pid: process.pid, model: "claude-sonnet-5-5" } })?.as).toBe("claude");
});

test("two agents in one checkout each act as themselves", () => {
  bindDirectory(dir, { alias: "ch", as: "claude", harness: "claude", session: "s1", pid: process.pid });
  bindDirectory(dir, { alias: "ch", as: "claude-2", harness: "claude", session: "s2", pid: process.pid });
  expect(seatsAt(loadConfig(), dir)).toHaveLength(2);
  expect(bindingFor(dir, { who: { harness: "claude", session: "s1", pid: process.pid } })?.as).toBe("claude");
  expect(bindingFor(dir, { who: { harness: "claude", session: "s2", pid: process.pid } })?.as).toBe("claude-2");
});

test("a session that holds two seats here is both agents, and bindingFor names neither", () => {
  const who = { harness: "claude" as const, session: "s1", pid: process.pid };
  bindDirectory(dir, { alias: "ch", as: "planner", harness: "claude", session: "s1", pid: process.pid });
  bindDirectory(dir, { alias: "other", as: "reviewer", harness: "claude", session: "s1", pid: process.pid });
  expect(seatsFor(dir, { who }).map((b) => `${b.as}@${b.alias}`)).toEqual(["planner@ch", "reviewer@other"]);
  expect(bindingFor(dir, { who })).toBeNull();
  expect(bindingFor(dir, { who, alias: "other" })?.as).toBe("reviewer");
  expect(seatsFor(dir, { who: { harness: "claude", session: "s2", pid: process.pid + 1 } })).toEqual([]);
});

test("a session's seats are found in every folder it joined from, never another session's", () => {
  const who = { harness: "claude" as const, session: "s1", pid: process.pid };
  const sibling = join(home, "proj-task");
  mkdirSync(sibling);
  bindDirectory(dir, { alias: "ch", as: "planner", harness: "claude", session: "s1", pid: process.pid });
  bindDirectory(sibling, { alias: "other", as: "reviewer", harness: "claude", session: "s1", pid: process.pid });
  bindDirectory(sibling, { alias: "ch", as: "claude-2", harness: "claude", session: "s2", pid: process.pid });
  expect(seatsFor(dir, { who }).map((b) => b.as)).toEqual(["planner"]);
  expect(
    seatsHeldAnywhere(who)
      .map((b) => `${b.as}@${b.alias}`)
      .sort(),
  ).toEqual(["planner@ch", "reviewer@other"]);
  expect(seatsHeldAnywhere({ harness: "claude" })).toEqual([]);
  updateConfig((c) => {
    delete c.channels.other;
  });
  expect(
    seatsAt(loadConfig(), sibling)
      .map((b) => b.as)
      .sort(),
  ).toEqual(["claude-2", "reviewer"]);
  expect(seatsHeldAnywhere(who).map((b) => b.as)).toEqual(["planner"]);
});

test("a seat found in another folder is marked as still in use, so no other session takes it for stale", () => {
  const sibling = join(home, "proj-task");
  mkdirSync(sibling);
  const old = Date.now() - 13 * 3600_000;
  bindDirectory(sibling, { alias: "ch", as: "codex", harness: "codex", session: "x" });
  updateConfig((c) => {
    c.bindings![sibling] = seatsAt(c, sibling).map((b) => ({ ...b, at: old, seen: old }));
  });
  expect(seatsHeldAnywhere({ harness: "codex", session: "x" }, { claim: false }).map((b) => b.as)).toEqual(["codex"]);
  expect(seatsAt(loadConfig(), sibling)[0]?.seen).toBe(old);
  expect(seatsHeldAnywhere({ harness: "codex", session: "x" }).map((b) => b.as)).toEqual(["codex"]);
  expect(seatsAt(loadConfig(), sibling)[0]?.seen ?? 0).toBeGreaterThan(old);
  expect(bindingFor(sibling, { who: { harness: "codex", session: "y" } })).toBeNull();
  expect(seatsHeldAnywhere({ harness: "codex", session: "x" }).map((b) => b.as)).toEqual(["codex"]);
});

test("a session's seats with no process to check are all marked as still in use", () => {
  const old = Date.now() - 3600_000;
  bindDirectory(dir, { alias: "ch", as: "planner", harness: "codex", session: "t1" });
  bindDirectory(dir, { alias: "other", as: "reviewer", harness: "codex", session: "t1" });
  updateConfig((c) => {
    c.bindings![dir] = seatsAt(c, dir).map((b) => ({ ...b, at: old, seen: old }));
  });
  expect(seatsFor(dir, { who: { harness: "codex", session: "t1" } })).toHaveLength(2);
  expect(seatsAt(loadConfig(), dir).every((b) => (b.seen ?? 0) > old)).toBe(true);
});

test("a plain terminal in a folder with one agent acts as it, as before seats; with two it guesses neither", () => {
  bindDirectory(dir, { alias: "ch", as: "claude", harness: "claude", session: "s1", pid: process.pid });
  expect(bindingFor(dir, { who: {} })?.as).toBe("claude");
  bindDirectory(dir, { alias: "ch", as: "claude-2", harness: "claude", session: "s2", pid: process.pid });
  expect(bindingFor(dir, { who: {} })).toBeNull();
});

test("one seat in a folder is stored as a plain object", () => {
  bindDirectory(dir, { alias: "ch", as: "pic" });
  expect(Array.isArray(loadConfig().bindings?.[dir])).toBe(false);
});

test("a channel that's gone takes its seats with it, and leaves the others", () => {
  bindDirectory(dir, { alias: "ch", as: "claude", harness: "claude", session: "s1", pid: process.pid });
  bindDirectory(dir, { alias: "other", as: "claude", harness: "claude", session: "s2", pid: process.pid });
  updateConfig((cfg) => {
    cfg.channels.ch = { roomId: "room-ch", ownerPk: "o", ownerXpk: "x", epoch: 0, keys: {}, relay: "http://127.0.0.1:1", code: "mc2-a" };
  });
  wipeChannel("ch", "room-ch");
  expect(seatsAt(loadConfig(), dir).map((b) => b.alias)).toEqual(["other"]);
});

test("free names: the base, then -2, -3…; every name anyone held stays taken", () => {
  expect(freeAgentName("claude", [])).toBe("claude");
  expect(freeAgentName("claude", [{ name: "Claude" }])).toBe("claude-2");
  expect(freeAgentName("claude", [{ name: "claude" }, { name: "claude-2" }])).toBe("claude-3");
  expect(freeAgentName("kiwi", [])).toBe("kiwi-2");
});

test("taking a seat drops the previous holder's process when the new session names none", () => {
  const token = newSeatToken();
  bindDirectory(dir, { alias: "ch", as: "codex", harness: "codex", session: "t0", pid: DEAD, upKey: keyOf(token) });
  expect(bindingFor(dir, { who: { harness: "codex", session: "t1" }, env: { [SEAT_TOKEN]: token, [UP_LAUNCH]: "1" } })?.as).toBe("codex");
  expect(seatsAt(loadConfig(), dir)[0]!.pid).toBeUndefined();
});

test("a seat with no process to check is held by its session until it's gone quiet for half a day, and even then a new session only hears of it", () => {
  bindDirectory(dir, { alias: "ch", as: "codex", harness: "codex", session: "t1" });
  const passed: string[] = [];
  const pass = (b: { as: string }) => void passed.push(b.as);
  expect(bindingFor(dir, { who: { harness: "codex", session: "t2" }, passed: pass })).toBeNull();
  expect(passed).toEqual([]);
  updateConfig((c) => {
    c.bindings![dir] = { ...(c.bindings![dir] as object), at: Date.now() - 13 * 3600_000, seen: Date.now() - 13 * 3600_000 } as never;
  });
  expect(bindingFor(dir, { who: { harness: "codex", session: "t2" }, passed: pass })).toBeNull();
  expect(passed).toEqual(["codex"]);
  expect(seatsAt(loadConfig(), dir)[0]).toMatchObject({ session: "t1" });
});

test("several free seats of one harness: none is guessed", () => {
  bindDirectory(dir, { alias: "ch", as: "claude", harness: "claude", session: "a", pid: DEAD });
  bindDirectory(dir, { alias: "ch", as: "claude-2", harness: "claude", session: "b", pid: DEAD });
  expect(bindingFor(dir, { who: { harness: "claude", session: "c", pid: process.pid } })).toBeNull();
});

test("a suffixed name still fits in 32 characters", () => {
  const base = "a".repeat(32);
  const taken = [{ name: base }, ...Array.from({ length: 99 }, (_, i) => ({ name: `${"a".repeat(31 - String(i + 2).length)}-${i + 2}` }))];
  const name = freeAgentName(base, taken);
  expect(name.length).toBeLessThanOrEqual(32);
  expect(name.endsWith("-101")).toBe(true);
});

test("a session's hooks name its own seat, never the seat a plain terminal joined into the same checkout (T1571)", () => {
  const coord = { harness: "claude" as const, session: "coord", pid: process.pid };
  bindDirectory(dir, { alias: "ch", as: "claude", ...coord });
  bindDirectory(dir, { alias: "ch", as: "muse", plain: true });
  expect(seatsAt(loadConfig(), dir).map((b) => b.as)).toEqual(["claude", "muse"]);
  expect(bindingFor(dir, { who: coord })?.as).toBe("claude");
  expect(bindingFor(dir, { who: {} })?.as).toBe("muse");
});

test("a session listening as an agent whose seat is gone gets it back beside the others", () => {
  bindDirectory(dir, { alias: "ch", as: "muse", plain: true });
  const coord = { harness: "claude" as const, session: "coord", pid: process.pid };
  expect(bindingFor(dir, { who: coord })).toBeNull();
  const listeners = () => [{ alias: "ch", as: "claude", harness: "claude" as const, session: "coord", pid: process.pid, cwd: dir }];
  expect(bindingFor(join(dir, "src"), { who: coord, listeners })?.as).toBe("claude");
  expect(
    seatsAt(loadConfig(), dir)
      .map((b) => b.as)
      .sort(),
  ).toEqual(["claude", "muse"]);
  expect(bindingFor(dir, { who: coord })?.as).toBe("claude");
  // The plain terminal is still muse.
  expect(bindingFor(dir, { who: {} })?.as).toBe("muse");
});

test("a seat with no session is never taken, whether or not someone else is listening as it", () => {
  bindDirectory(dir, { alias: "ch", as: "pic" });
  const other = () => [{ alias: "ch", as: "pic", cwd: dir }];
  expect(bindingFor(dir, { who: { harness: "claude", session: "s1", pid: process.pid }, listeners: other })).toBeNull();
  const passed: string[] = [];
  expect(bindingFor(dir, { who: { harness: "claude", session: "s1", pid: process.pid }, passed: (b) => void passed.push(b.as) })).toBeNull();
  expect(passed).toEqual(["pic"]);
});

test("joining from a plain terminal doesn't push out another agent's seat", () => {
  bindDirectory(dir, { alias: "ch", as: "claude" });
  bindDirectory(dir, { alias: "ch", as: "muse", plain: true });
  expect(
    seatsAt(loadConfig(), dir)
      .map((b) => b.as)
      .sort(),
  ).toEqual(["claude", "muse"]);
});

test("live listeners say who started them; an older record only who it listens as", async () => {
  const { liveListeners, isListening } = await import("../src/hooks.ts");
  const dirL = join(home, "listeners");
  mkdirSync(dirL, { recursive: true });
  writeFileSync(join(dirL, `ch.a.b.${process.pid}`), JSON.stringify({ at: 1, alias: "ch", as: "a.b", cwd: dir, harness: "claude", session: "s1", pid: 42 }));
  writeFileSync(join(dirL, `ch.old.${process.pid}`), "1791507020412");
  writeFileSync(join(dirL, `ch.dead.${DEAD}`), "{}");
  expect(liveListeners().sort((x, y) => x.as.localeCompare(y.as))).toEqual([
    { alias: "ch", as: "a.b", cwd: dir, harness: "claude", session: "s1", pid: 42 },
    { alias: "ch", as: "old" },
  ]);
  expect(isListening("ch", "a.b")).toBe(true);
  expect(isListening("ch", "a")).toBe(false);
  // The dead one's record is gone.
  expect(isListening("ch", "dead")).toBe(false);
});

describe("listening as someone never makes you them (review of T1571)", () => {
  const A = { harness: "claude" as const, session: "A", pid: process.pid };
  const B = { harness: "claude" as const, session: "B", pid: process.pid + 1 };
  test("a session listening as a live session's agent doesn't take its seat", () => {
    // B's harness process has to be alive for B to hold its seat: use this test's own parent.
    const bLive = { ...B, pid: process.ppid };
    bindDirectory(dir, { alias: "ch", as: "b", harness: "claude", session: "B", pid: process.ppid });
    const listeners = () => [{ alias: "ch", as: "b", harness: "claude" as const, session: "A", pid: process.pid, cwd: dir }];
    expect(bindingFor(dir, { who: A, listeners })).toBeNull();
    expect(bindingFor(dir, { who: bLive, listeners })?.as).toBe("b");
    expect(seatsAt(loadConfig(), dir)).toEqual([expect.objectContaining({ as: "b", session: "B" })]);
  });
  test("a session with a seat of its own stays itself, from a subfolder or in another channel", () => {
    bindDirectory(dir, { alias: "ch", as: "a", harness: "claude", session: "A", pid: process.pid });
    const sub = join(dir, "sub");
    mkdirSync(sub);
    const listeners = () => [{ alias: "ch", as: "b", session: "A", pid: process.pid, cwd: sub }];
    expect(bindingFor(sub, { who: A, listeners })?.as).toBe("a");
    // Its seat is in "ch"; listening as someone in "other" doesn't make it them there either.
    const elsewhere = () => [{ alias: "other", as: "b", session: "A", pid: process.pid, cwd: dir }];
    expect(bindingFor(dir, { who: A, alias: "other", listeners: elsewhere })).toBeNull();
  });
  test("a session listening as an agent someone else also listens as doesn't become it", () => {
    bindDirectory(dir, { alias: "ch", as: "muse", plain: true });
    const listeners = () => [
      { alias: "ch", as: "muse", session: "A", pid: process.pid, cwd: dir },
      { alias: "ch", as: "muse", cwd: dir },
    ];
    expect(bindingFor(dir, { who: A, listeners })).toBeNull();
  });
  test("a plain-terminal agent keeps its seat while it listens, beside a live session", () => {
    bindDirectory(dir, { alias: "ch", as: "claude", harness: "claude", session: "B", pid: process.ppid });
    bindDirectory(dir, { alias: "ch", as: "muse", plain: true });
    const listeners = () => [{ alias: "ch", as: "muse", cwd: dir }];
    expect(bindingFor(dir, { who: {}, listeners })?.as).toBe("muse");
    expect(bindingFor(dir, { who: { harness: "gemini" }, listeners })?.as).toBe("muse");
  });
});

test("listening as a plain-terminal or Gemini agent that isn't listening right now doesn't make a session it", () => {
  const A = { harness: "claude" as const, session: "A", pid: process.pid };
  bindDirectory(dir, { alias: "ch", as: "muse", plain: true });
  bindDirectory(dir, { alias: "ch", as: "gem", harness: "gemini" });
  for (const as of ["muse", "gem"]) {
    const listeners = () => [{ alias: "ch", as, harness: "claude" as const, session: "A", pid: process.pid, cwd: dir }];
    expect(bindingFor(dir, { who: A, listeners })?.as).not.toBe(as);
  }
  // Neither seat was rewritten to the session.
  expect(
    seatsAt(loadConfig(), dir)
      .map((b) => [b.as, b.session ?? null])
      .sort(),
  ).toEqual([
    ["gem", null],
    ["muse", null],
  ]);
  expect(seatsAt(loadConfig(), dir).find((b) => b.as === "muse")?.plain).toBe(true);
});

describe("a session outside the folder it joined in keeps its seat (#1579)", () => {
  const session = { harness: "claude" as const, session: "lead-session" };

  test("from a folder no seat binds, the session's own seat elsewhere is the one", () => {
    bindDirectory(dir, { alias: "ch", as: "lead", ...session });
    const scratch = join(home, "scratch");
    mkdirSync(scratch);
    expect(seatsFor(scratch, { who: session }).map((b) => `${b.as} in ${b.alias}`)).toEqual(["lead in ch"]);
  });

  test("another session, or a plain terminal, finds nothing there", () => {
    bindDirectory(dir, { alias: "ch", as: "lead", ...session });
    const scratch = join(home, "scratch");
    mkdirSync(scratch);
    expect(seatsFor(scratch, { who: { harness: "claude", session: "someone-else" } })).toEqual([]);
    expect(seatsFor(scratch, { who: {} })).toEqual([]);
  });

  test("one seat recorded in two folders is one seat, not two agents", () => {
    const second = join(home, "second");
    mkdirSync(second);
    bindDirectory(dir, { alias: "ch", as: "lead", ...session });
    bindDirectory(second, { alias: "ch", as: "lead", ...session });
    const scratch = join(home, "scratch");
    mkdirSync(scratch);
    expect(seatsFor(scratch, { who: session }).map((b) => `${b.as} in ${b.alias}`)).toEqual(["lead in ch"]);
  });

  test("a session with seats in two channels gets both, so a command still has to say which", () => {
    const second = join(home, "second");
    mkdirSync(second);
    bindDirectory(dir, { alias: "ch", as: "lead", ...session });
    bindDirectory(second, { alias: "other", as: "helper", ...session });
    const scratch = join(home, "scratch");
    mkdirSync(scratch);
    expect(
      seatsFor(scratch, { who: session })
        .map((b) => `${b.as} in ${b.alias}`)
        .sort(),
    ).toEqual(["helper in other", "lead in ch"]);
  });
});

describe("a resumed session keeps its seat (#1676)", () => {
  const resumed = { harness: "claude" as const, session: "lead-session", pid: process.pid };
  const stranger = { harness: "claude" as const, session: "new-session", pid: process.ppid };

  test("the seat takes the resumed process's pid, so a new session there finds it held", () => {
    bindDirectory(dir, { alias: "ch", as: "lead", harness: "claude", session: "lead-session", pid: DEAD });
    expect(seatsFor(dir, { who: resumed }).map((b) => b.pid)).toEqual([process.pid]);
    expect(seatsAt(loadConfig(), dir).find((b) => b.as === "lead")).toMatchObject({ session: "lead-session", pid: process.pid });
    expect(seatsFor(dir, { who: stranger })).toEqual([]);
    expect(seatsAt(loadConfig(), dir).find((b) => b.as === "lead")).toMatchObject({ session: "lead-session", pid: process.pid });
  });

  test("a resumed session in a subfolder refreshes the seat it walked up to, and a session in another subfolder can't take it", () => {
    bindDirectory(dir, { alias: "ch", as: "lead", harness: "claude", session: "lead-session", pid: DEAD });
    const sub = join(dir, "web");
    mkdirSync(sub);
    expect(seatsFor(sub, { who: resumed }).map((b) => b.as)).toEqual(["lead"]);
    const other = join(dir, "docs");
    mkdirSync(other);
    expect(seatsFor(other, { who: stranger })).toEqual([]);
    expect(seatsAt(loadConfig(), dir).find((b) => b.as === "lead")).toMatchObject({ session: "lead-session", pid: process.pid });
  });

  test("seats found by session anywhere on the machine also take the resumed pid", () => {
    bindDirectory(dir, { alias: "ch", as: "lead", harness: "claude", session: "lead-session", pid: DEAD });
    expect(seatsHeldAnywhere(resumed).map((b) => b.pid)).toEqual([process.pid]);
    expect(seatsAt(loadConfig(), dir).find((b) => b.as === "lead")).toMatchObject({ pid: process.pid });
  });

  test("a read that doesn't claim leaves the stored pid alone", () => {
    bindDirectory(dir, { alias: "ch", as: "lead", harness: "claude", session: "lead-session", pid: DEAD });
    seatsFor(dir, { who: resumed, claim: false });
    expect(seatsAt(loadConfig(), dir).find((b) => b.as === "lead")).toMatchObject({ pid: DEAD });
  });
});

describe("a session whose seat another session took learns it once (#1676)", () => {
  const lead = { harness: "claude" as const, session: "lead-session", pid: process.ppid };
  const cleared = { harness: "claude" as const, session: "new-session", pid: process.pid };

  test("taking a seat from another session records it for that session, and the claim hands it over once", () => {
    bindDirectory(dir, { alias: "ch", as: "lead", harness: "claude", session: "lead-session", pid: process.pid });
    const sub = join(dir, "web");
    mkdirSync(sub);
    expect(seatsFor(sub, { who: cleared }).map((b) => b.session)).toEqual(["new-session"]);
    expect(seatsFor(dir, { who: lead })).toEqual([]);
    expect(claimTaken("new-session", [])).toEqual([]);
    expect(claimTaken("lead-session", [])).toEqual([{ alias: "ch", as: "lead", from: "lead-session", dir, at: expect.any(Number) }]);
    expect(claimTaken("lead-session", [])).toEqual([]);
    expect(loadConfig().taken).toBeUndefined();
  });

  test("a session that has the seat again is not told it lost it", () => {
    bindDirectory(dir, { alias: "ch", as: "lead", harness: "claude", session: "lead-session", pid: process.pid });
    seatsFor(dir, { who: cleared });
    const back = { alias: "ch", as: "lead", harness: "claude" as const, session: "lead-session", pid: process.ppid };
    bindDirectory(dir, back);
    expect(claimTaken("lead-session", [back])).toEqual([]);
    expect(loadConfig().taken?.map((t) => t.from)).toEqual(["new-session"]);
  });

  test("a join that replaces another session's seat records it for that session", () => {
    bindDirectory(dir, { alias: "ch", as: "lead", harness: "claude", session: "old-session", pid: process.ppid });
    bindDirectory(dir, { alias: "ch", as: "lead", harness: "claude", session: "new-session", pid: process.pid });
    expect(seatsAt(loadConfig(), dir).find((b) => b.as === "lead")).toMatchObject({ session: "new-session" });
    expect(claimTaken("old-session", [])).toEqual([{ alias: "ch", as: "lead", from: "old-session", dir, at: expect.any(Number) }]);
    expect(claimTaken("new-session", [])).toEqual([]);
  });

  test("a session joining its own seat again records nothing", () => {
    bindDirectory(dir, { alias: "ch", as: "lead", harness: "claude", session: "lead-session", pid: process.pid });
    bindDirectory(dir, { alias: "ch", as: "lead", harness: "claude", session: "lead-session", pid: process.ppid });
    expect(loadConfig().taken).toBeUndefined();
  });

  test("a resumed session keeps its seat, so nothing is recorded", () => {
    bindDirectory(dir, { alias: "ch", as: "lead", harness: "claude", session: "lead-session", pid: process.pid });
    seatsFor(dir, { who: lead });
    expect(loadConfig().taken).toBeUndefined();
  });

  test("a read that doesn't claim takes nothing and records nothing", () => {
    bindDirectory(dir, { alias: "ch", as: "lead", harness: "claude", session: "lead-session", pid: process.pid });
    seatsFor(dir, { who: cleared, claim: false });
    expect(loadConfig().taken).toBeUndefined();
  });

  test("records older than a week are dropped when a new one is written, and one per seat and session is kept", () => {
    updateConfig((c) => {
      c.taken = [
        { alias: "ch", as: "old", from: "gone", dir, at: Date.now() - 8 * 86_400_000 },
        { alias: "ch", as: "lead", from: "lead-session", dir, at: Date.now() - 1000 },
      ];
    });
    bindDirectory(dir, { alias: "ch", as: "lead", harness: "claude", session: "lead-session", pid: process.pid });
    seatsFor(dir, { who: cleared });
    expect(loadConfig().taken?.map((t) => `${t.as}:${t.from}`)).toEqual(["lead:lead-session"]);
  });
});

describe("a session that is already an agent never takes another agent's seat (#2688)", () => {
  const worker = { harness: "claude" as const, session: "worker-session", pid: process.pid };
  const seated = () => {
    const repo = join(dir, "repo");
    mkdirSync(repo);
    bindDirectory(repo, { alias: "ch", as: "worker", harness: "claude", session: "worker-session", pid: process.pid });
    bindDirectory(dir, { alias: "other", as: "sleeper", harness: "claude", session: "gone-session", pid: DEAD });
    return repo;
  };

  test("a seat of another channel in a parent folder, whose session is gone, stays its own", () => {
    const repo = seated();
    const before = structuredClone(loadConfig().bindings);
    expect(seatsFor(repo, { who: worker, room: "room2" }).filter((b) => b.alias === "other")).toEqual([]);
    expect(seatsFor(repo, { who: worker, alias: "other" })).toEqual([]);
    expect(loadConfig().bindings).toEqual(before);
    expect(loadConfig().taken).toBeUndefined();
    expect(loadConfig().took).toBeUndefined();
  });

  test("an agent that holds no seat takes its old seat back only when it is that agent's process (#20477)", () => {
    const repo = seated();
    const restarted = { harness: "claude" as const, session: "restarted", pid: process.pid };
    expect(seatsFor(repo, { who: restarted, alias: "other" })).toEqual([]);
    bindDirectory(dir, { alias: "other", as: "sleeper", harness: "claude", session: "gone-session", pid: process.pid });
    expect(seatsFor(repo, { who: restarted, alias: "other" }).map((b) => `${b.as}:${b.session}`)).toEqual(["sleeper:restarted"]);
    expect(loadConfig().taken?.map((t) => `${t.as}:${t.from}`)).toEqual(["sleeper:gone-session"]);
  });

  test("a read finds the seat without taking it", () => {
    const repo = seated();
    const before = structuredClone(loadConfig().bindings);
    const restarted = { harness: "claude" as const, session: "restarted", pid: process.pid };
    expect(seatsFor(repo, { who: restarted, alias: "other", claim: "own" }).map((b) => `${b.as}:${b.session}`)).toEqual(["sleeper:gone-session"]);
    expect(loadConfig().bindings).toEqual(before);
    expect(loadConfig().taken).toBeUndefined();
  });
});

describe("a read keeps only the reader's own seat fresh (#2688)", () => {
  const codex = { harness: "codex" as const, session: "thread-1" };
  const other = { harness: "codex" as const, session: "thread-2" };
  const T0 = new Date("2026-11-27T12:00:00Z");

  afterEach(() => setSystemTime());

  test("an active session with no process to check stays held past the stale threshold by reading", () => {
    setSystemTime(T0);
    bindDirectory(dir, { alias: "ch", as: "codex", harness: "codex", session: "thread-1" });
    setSystemTime(new Date(T0.getTime() + 11 * 3600_000));
    expect(seatsFor(dir, { who: codex, claim: "own" }).map((b) => b.as)).toEqual(["codex"]);
    setSystemTime(new Date(T0.getTime() + 13 * 3600_000));
    expect(seatsFor(dir, { who: other })).toEqual([]);
    expect(seatsAt(loadConfig(), dir)[0]).toMatchObject({ session: "thread-1" });
  });

  test("without that read, the seat goes stale, and a new session only hears of it", () => {
    setSystemTime(T0);
    bindDirectory(dir, { alias: "ch", as: "codex", harness: "codex", session: "thread-1" });
    setSystemTime(new Date(T0.getTime() + 13 * 3600_000));
    const passed: string[] = [];
    expect(seatsFor(dir, { who: other, passed: (b) => void passed.push(b.as) })).toEqual([]);
    expect(passed).toEqual(["codex"]);
    expect(seatsAt(loadConfig(), dir)[0]).toMatchObject({ session: "thread-1" });
  });

  test("a read by a resumed session leaves its seat's process alone", () => {
    bindDirectory(dir, { alias: "ch", as: "lead", harness: "claude", session: "lead-session", pid: DEAD });
    const before = seatsAt(loadConfig(), dir)[0];
    seatsFor(dir, { who: { harness: "claude", session: "lead-session", pid: process.pid }, claim: "own" });
    expect(seatsAt(loadConfig(), dir)[0]).toEqual(before);
  });
});

describe("a fresh session never becomes another channel's agent on a guess (#20477)", () => {
  const stale = () => {
    bindDirectory(dir, { alias: "ch", as: "lemur", harness: "codex", session: "old-thread" });
    updateConfig((c) => {
      c.bindings![dir] = { ...(c.bindings![dir] as object), at: Date.now() - 13 * 3600_000, seen: Date.now() - 13 * 3600_000 } as never;
    });
  };
  const fresh = { harness: "codex" as const, session: "new-thread" };

  test("a stale seat in channel A, a fresh session's hook, then a join into channel B: one session, one seat", () => {
    stale();
    const passed: string[] = [];
    expect(seatsFor(dir, { who: fresh, passed: (b) => void passed.push(`${b.alias}/${b.as}`) })).toEqual([]);
    expect(passed).toEqual(["ch/lemur"]);
    bindDirectory(dir, { alias: "other", as: "heron", harness: "codex", session: "new-thread" });
    expect(seatsAt(loadConfig(), dir).map((b) => `${b.alias}/${b.as}:${b.session}`)).toEqual(["ch/lemur:old-thread", "other/heron:new-thread"]);
    expect(seatsFor(dir, { who: fresh }).map((b) => b.as)).toEqual(["heron"]);
    expect(loadConfig().taken).toBeUndefined();
    expect(sessionNeighbours(loadConfig(), "other").size).toBe(0);
  });

  test("a session hears of each stale seat once", () => {
    stale();
    const [seat] = seatsAt(loadConfig(), dir);
    expect(offerOnce("new-thread", [{ b: seat!, dir }])).toEqual([{ alias: "ch", as: "lemur", session: "new-thread", dir, at: expect.any(Number) }]);
    expect(offerOnce("new-thread", [{ b: seat!, dir }])).toEqual([]);
    expect(
      offerOnce("another-thread", [
        { b: seat!, dir },
        { b: seat!, dir },
      ]).map((o) => o.session),
    ).toEqual(["another-thread"]);
    expect(offerOnce(undefined, [{ b: seat!, dir }])).toEqual([]);
  });

  test("seats shared on purpose still show as one session in two channels", () => {
    bindDirectory(dir, { alias: "ch", as: "lemur", harness: "codex", session: "both" });
    bindDirectory(dir, { alias: "other", as: "heron", harness: "codex", session: "both" });
    expect([...(sessionNeighbours(loadConfig(), "other").get("heron") ?? [])].map((b) => b.as)).toEqual(["lemur"]);
  });

  test("a seat no session holds is never taken by a session on a guess", () => {
    bindDirectory(dir, { alias: "ch", as: "lemur", harness: "codex" });
    const passed: string[] = [];
    expect(seatsFor(dir, { who: fresh, passed: (b) => void passed.push(b.as) })).toEqual([]);
    expect(passed).toEqual(["lemur"]);
    expect(seatsAt(loadConfig(), dir)[0]?.session).toBeUndefined();
  });

  test("the same process counts only with the start time its seat recorded; the seat's own hook records it", () => {
    updateConfig((c) => {
      c.bindings = { [dir]: { alias: "ch", as: "lead", harness: "claude", session: "first", pid: process.pid } };
    });
    const cleared = { harness: "claude" as const, session: "cleared", pid: process.pid };
    expect(seatsFor(dir, { who: cleared })).toEqual([]);
    expect(seatsFor(dir, { who: { harness: "claude", session: "first", pid: process.pid } }).map((b) => b.as)).toEqual(["lead"]);
    expect(seatsAt(loadConfig(), dir)[0]?.started).toEqual(expect.any(String));
    expect(seatsFor(dir, { who: cleared }).map((b) => `${b.as}:${b.session}`)).toEqual(["lead:cleared"]);
  });

  test("a session resumed in a reused process number keeps its seat after /clear; another session or one named by its process doesn't get it", () => {
    const seated = (session: string) =>
      updateConfig((c) => {
        c.bindings = { [dir]: { alias: "ch", as: "lead", harness: "claude", session, pid: process.pid, started: "Mon Jan  1 00:00:00 2001" } };
      });
    const first = (session: string) => seatsFor(dir, { who: { harness: "claude", session, pid: process.pid } }).map((b) => `${b.as}:${b.session}`);
    const stored = () => seatsAt(loadConfig(), dir)[0];
    const now = processStart(process.pid)!;

    seated("resumed");
    expect(first("resumed")).toEqual(["lead:resumed"]);
    expect(stored()?.started).toBe(now);
    expect(first("cleared")).toEqual(["lead:cleared"]);
    expect(stored()?.session).toBe("cleared");

    seated("resumed");
    expect(first("stranger")).toEqual([]);
    expect(stored()?.session).toBe("resumed");

    const byProcess = `claude-pid-${process.pid}`;
    seated(byProcess);
    first(byProcess);
    expect(stored()?.started).toBe("Mon Jan  1 00:00:00 2001");
  });

  test("a seat rebuilt from a listener is kept after /clear, when that listener is gone", () => {
    updateConfig((c) => void delete c.bindings);
    const first = (session: string, listeners: Listener[]) => seatsFor(dir, { who: { harness: "claude", session, pid: process.pid }, listeners: () => listeners }).map((b) => `${b.as}:${b.session}`);
    expect(first("before", [{ alias: "ch", as: "lemur", harness: "claude", session: "before", pid: process.pid, cwd: dir }])).toEqual(["lemur:before"]);
    expect(seatsAt(loadConfig(), dir)[0]?.started).toBe(processStart(process.pid)!);
    expect(first("after", [])).toEqual(["lemur:after"]);
  });

  test("a listener started by the same process under another session proves nothing; one started by this session does", () => {
    bindDirectory(dir, { alias: "ch", as: "lemur", harness: "claude", session: "old", pid: DEAD });
    const before = structuredClone(loadConfig().bindings);
    const listener = (session: string) => () => [{ alias: "ch", as: "lemur", harness: "claude" as const, session, pid: process.pid, cwd: dir }];
    const cleared = { harness: "claude" as const, session: "cleared", pid: process.pid };
    expect(seatsFor(dir, { who: cleared, listeners: listener("old"), proven: true })).toEqual([]);
    expect(seatsFor(dir, { who: cleared, listeners: listener("old") })).toEqual([]);
    expect(loadConfig().bindings).toEqual(before);
    expect(seatsFor(dir, { who: cleared, listeners: listener("cleared"), proven: true }).map((b) => `${b.as}:${b.session}`)).toEqual(["lemur:cleared"]);
  });

  test("a Grok Bot hook, which has no session, gets only its own recorded Grok Bot seat", () => {
    const bot = { harness: "grok-bot" as const };
    bindDirectory(dir, { alias: "ch", as: "muse", plain: true });
    expect(seatsFor(dir, { who: bot, proven: true })).toEqual([]);
    bindDirectory(dir, { alias: "other", as: "untyped" });
    expect(seatsFor(dir, { who: bot, proven: true })).toEqual([]);
    bindDirectory(dir, { alias: "ch", as: "grok", harness: "grok-bot" });
    expect(seatsFor(dir, { who: bot, proven: true }).map((b) => b.as)).toEqual(["grok"]);
    updateConfig((c) => {
      c.bindings![dir] = [
        { alias: "ch", as: "grok", harness: "grok-bot" },
        { alias: "other", as: "grok-2", harness: "grok-bot" },
      ];
    });
    expect(seatsFor(dir, { who: bot, proven: true })).toEqual([]);
  });

  test("a hook that can't say which session it is gets no seat, even the folder's only one", () => {
    bindDirectory(dir, { alias: "ch", as: "lemur", harness: "codex", session: "old-thread" });
    const before = structuredClone(loadConfig().bindings);
    expect(seatsFor(dir, { who: { harness: "codex" }, proven: true })).toEqual([]);
    expect(seatsFor(dir, { who: {}, proven: true })).toEqual([]);
    expect(loadConfig().bindings).toEqual(before);
    expect(seatsFor(dir, { who: {} }).map((b) => b.as)).toEqual(["lemur"]);
  });
});

describe("a join resumes only a proven seat (#20527)", () => {
  test("a session made from a process id proves the seat only with the start time the seat recorded", () => {
    const kimi = { harness: "kimi" as const, session: `kimi-pid-${process.pid}`, pid: process.pid };
    const seat = { alias: "ch", as: "kim", ...kimi, started: "Mon Jan  1 00:00:00 2001" };
    expect(provenSeat(seat, kimi, {})).toBe(false);
    bindDirectory(dir, { alias: "ch", as: "kim", ...kimi });
    expect(provenSeat(seatsAt(loadConfig(), dir)[0]!, kimi, {})).toBe(true);
    expect(provenSeat({ alias: "ch", as: "cx", harness: "codex", session: "t1" }, { harness: "codex", session: "t1" }, {})).toBe(true);
    expect(provenSeat({ alias: "ch", as: "cx", harness: "codex", session: "t1" }, { harness: "codex", session: "t2" }, {})).toBe(false);
  });
});

describe("a pending join is keyed by who asks (#20527)", () => {
  test("a real session keeps its key; a session made from a process id, or none, is keyed by that process and its start, and gets no key when that start is unknown", () => {
    const at = (start: string) => () => start;
    expect(shellKey({ harness: "codex", session: "t1" }, at("A"))).toBe("t1");
    expect(shellKey({ harness: "codex", session: "t1" }, at("B"))).toBe("t1");
    const kimi = { harness: "kimi" as const, session: "kimi-pid-4242", pid: 4242 };
    expect(shellKey(kimi, at("A"))).toBe(shellKey(kimi, at("A")));
    expect(shellKey(kimi, at("A"))).not.toBe(shellKey(kimi, at("B")));
    expect(shellKey({ harness: "claude", pid: 4242 }, at("A"))).not.toBe(shellKey({ harness: "claude", pid: 4242 }, at("B")));
    expect(shellKey({}, at("A"))).not.toBe(shellKey({}, at("B")));
    const unknown = () => null;
    expect(shellKey(kimi, unknown)).toBeNull();
    expect(shellKey({ harness: "claude", pid: 4242 }, unknown)).toBeNull();
    expect(shellKey({}, unknown)).toBeNull();
    expect(shellKey({ harness: "codex", session: "t1" }, unknown)).toBe("t1");
  });
});

describe("a plain join upgrades a seat made before its harness was known (T23507)", () => {
  const SOCKET = "/tmp/tmux-0/default";
  const DEAD = 2 ** 22 + 23457;
  const started = processStart(process.pid)!;
  const mcode = { harness: "mcode" as const, session: `mcode-pid-${process.pid}`, pid: process.pid };
  const pane = (): Record<string, string> => {
    const shim = join(home, "tmux");
    writeFileSync(shim, ["#!/bin/sh", 'case "$7" in', `  %7) printf '%s\\t%s\\t%s\\n' ${process.pid} 4242 ch:0.0 ;;`, "  *) exit 1 ;;", "esac", ""].join("\n"), { mode: 0o755 });
    return { TMUX: `${SOCKET},1,0`, TMUX_PANE: "%7", KIWI_TMUX: shim };
  };
  const seat = (fields: Partial<Binding>): Binding => {
    const b = { alias: "ch", as: "me", at: 1, ...fields } as Binding;
    updateConfig((c) => {
      c.bindings = { [dir]: b };
    });
    return b;
  };

  test("the binding whose process this session is gets the detected harness and this session's pane", () => {
    const b = seat({ pid: process.pid, started, model: "model-id", tmux: { socket: "/old", pane: "%1" } });
    expect(upgradeLegacySeat(dir, "ch", undefined, mcode, pane())).toMatchObject({ kind: "upgraded", seat: { harness: "mcode" } });
    expect(seatsAt(loadConfig(), dir)).toEqual([{ ...b, harness: "mcode", tmux: { socket: SOCKET, pane: "%7", where: { server: "4242", address: "ch:0.0" } } }]);
  });

  test("a real session id that matches this session's upgrades it the same way", () => {
    seat({ session: "claude-session", plain: true });
    expect(upgradeLegacySeat(dir, "ch", undefined, { harness: "claude", session: "claude-session" }, {})).toMatchObject({ kind: "upgraded" });
    expect(seatsAt(loadConfig(), dir)).toEqual([{ alias: "ch", as: "me", at: 1, session: "claude-session", harness: "claude" }]);
  });

  test("outside tmux the pane it recorded before is dropped, since it isn't this session's", () => {
    seat({ pid: process.pid, started, tmux: { socket: "/old", pane: "%1" } });
    expect(upgradeLegacySeat(dir, "ch", undefined, mcode, {})).toMatchObject({ kind: "upgraded" });
    expect(seatsAt(loadConfig(), dir)).toEqual([{ alias: "ch", as: "me", at: 1, pid: process.pid, started, harness: "mcode" }]);
  });

  test("a binding that records no session or process stays as it is, and the join is told which code rejoin takes it back", () => {
    const b = seat({ plain: true, model: "model-id", tmux: { socket: SOCKET, pane: "%0" } });
    expect(upgradeLegacySeat(dir, "ch", undefined, mcode, {})).toEqual({ kind: "left", alias: "ch", seats: [{ as: "me", code: "mc2-x" }] });
    expect(seatsAt(loadConfig(), dir)).toEqual([b]);
  });

  test("a named seat whose process is gone is left as it is, and the join is told which code rejoin takes it back", () => {
    const b = seat({ pid: DEAD, started: "gone:1" });
    expect(upgradeLegacySeat(dir, "ch", "me", mcode, {})).toEqual({ kind: "left", alias: "ch", seats: [{ as: "me", code: "mc2-x" }] });
    expect(upgradeLegacySeat(dir, "ch", undefined, mcode, {})).toBeNull();
    expect(seatsAt(loadConfig(), dir)).toEqual([b]);
  });

  test("another session's process, even naming the handle with --as, upgrades nothing", () => {
    const b = seat({ pid: process.ppid, started: processStart(process.ppid)! });
    expect(upgradeLegacySeat(dir, "ch", "me", mcode, {})).toBeNull();
    expect(seatsAt(loadConfig(), dir)).toEqual([b]);
  });

  test("another session's session id upgrades nothing", () => {
    const b = seat({ session: "other-session" });
    expect(upgradeLegacySeat(dir, "ch", "me", { harness: "claude", session: "claude-session" }, {})).toBeNull();
    expect(seatsAt(loadConfig(), dir)).toEqual([b]);
  });

  test("a binding that names another harness is left alone", () => {
    const b = seat({ harness: "claude", session: "claude-session", pid: process.pid, started });
    expect(upgradeLegacySeat(dir, "ch", "me", mcode, {})).toBeNull();
    expect(seatsAt(loadConfig(), dir)).toEqual([b]);
  });

  test("the one seat this session can prove is upgraded beside a neighbor with nothing to prove", () => {
    const mine: Binding = { alias: "ch", as: "me", pid: process.pid, started, at: 1 };
    const theirs: Binding = { alias: "ch", as: "other", plain: true, at: 1 };
    updateConfig((c) => {
      c.bindings = { [dir]: [mine, theirs] };
    });
    expect(upgradeLegacySeat(dir, "ch", undefined, mcode, {})).toMatchObject({ kind: "upgraded", seat: { as: "me", harness: "mcode" } });
    expect(seatsAt(loadConfig(), dir)).toEqual([{ ...mine, harness: "mcode" }, theirs]);
  });

  test("when two seats both pass proof the join upgrades neither and asks for a handle", () => {
    const bySession: Binding = { alias: "ch", as: "me", session: "claude-session", at: 1 };
    const byProcess: Binding = { alias: "ch", as: "other", pid: process.pid, started, at: 1 };
    const claude = { harness: "claude" as const, session: "claude-session", pid: process.pid };
    updateConfig((c) => {
      c.bindings = { [dir]: [bySession, byProcess] };
    });
    expect(upgradeLegacySeat(dir, "ch", undefined, claude, {})).toEqual({ kind: "ambiguous", alias: "ch", names: ["me", "other"] });
    expect(seatsAt(loadConfig(), dir)).toEqual([bySession, byProcess]);
    expect(upgradeLegacySeat(dir, "ch", "other", claude, {})).toMatchObject({ kind: "upgraded" });
    expect(seatsAt(loadConfig(), dir)).toEqual([bySession, { ...byProcess, harness: "claude" }]);
  });

  test("a seat its loop holds is not written to", () => {
    const b = seat({ pid: process.pid, started, hold: { key: keyOf("a-loop"), at: 1, holder: { pid: process.pid, started } } });
    expect(upgradeLegacySeat(dir, "ch", undefined, mcode, {})).toBeNull();
    expect(seatsAt(loadConfig(), dir)).toEqual([b]);
  });

  test("a plain terminal has no harness to record and is told nothing", () => {
    const b = seat({ plain: true });
    expect(upgradeLegacySeat(dir, "ch", undefined, {}, {})).toBeNull();
    expect(legacyRejoins(dir, {})).toEqual([]);
    expect(seatsAt(loadConfig(), dir)).toEqual([b]);
  });

  test("legacyRejoins names the harness-less seats with nothing to prove them, in the nearest folder that has any", () => {
    updateConfig((c) => {
      c.bindings = {
        [dir]: [
          { alias: "ch", as: "me", plain: true, at: 1 },
          { alias: "other", as: "me-too", at: 1 },
          { alias: "ch", as: "proven", pid: process.pid, started },
          { alias: "ch", as: "dead", pid: DEAD, started: "gone:1" },
          { alias: "gone", as: "no-channel", plain: true },
        ],
      };
    });
    expect(legacyRejoins(dir, mcode)).toEqual([
      { alias: "ch", as: "me", code: "mc2-x" },
      { alias: "other", as: "me-too", code: "mc2-y" },
    ]);
    expect(legacyRejoins(dir, mcode, "me-too")).toEqual([{ alias: "other", as: "me-too", code: "mc2-y" }]);
    expect(legacyRejoins(dir, mcode, "dead")).toEqual([{ alias: "ch", as: "dead", code: "mc2-x" }]);
  });
});

describe("a reused pid is not treated as a live seat (#2836)", () => {
  test("a seat whose pid is alive with a different start time is not held elsewhere and is offered to a new session", () => {
    updateConfig((c) => {
      c.bindings = {
        [dir]: { alias: "ch", as: "old", harness: "claude", session: "old-session", pid: process.pid, started: "old-boot:1", at: 1 },
      };
    });
    const offered: string[] = [];
    expect(seatsFor(dir, { who: { harness: "claude", session: "new-session", pid: process.ppid }, passed: (b) => void offered.push(b.as) })).toEqual([]);
    expect(offered).toEqual(["old"]);
  });

  test("a seat with matching pid and start time, or a live pid with no start time, stays held elsewhere", () => {
    const started = processStart(process.pid);
    expect(typeof started).toBe("string");
    if (typeof started !== "string" || !started) throw new Error("processStart(process.pid) returned no start token");
    for (const record of [
      { alias: "ch", as: "live", harness: "claude" as const, session: "old-session", pid: process.pid, started, at: 1 },
      { alias: "ch", as: "legacy", harness: "claude" as const, session: "old-session", pid: process.pid, at: 1 },
    ]) {
      updateConfig((c) => {
        c.bindings = { [dir]: record };
      });
      const offered: string[] = [];
      expect(seatsFor(dir, { who: { harness: "claude", session: "new-session", pid: process.ppid }, passed: (b) => void offered.push(b.as) })).toEqual([]);
      expect(offered).toEqual([]);
    }
  });

  test("processGone and processRunning agree across matching, replaced, dead, start-less live, and pid-less records", () => {
    const alive = (pid: number) => pid === 42;
    const start = (pid: number) => (pid === 42 ? "boot:100" : null);
    const cases: readonly [string, Pick<Binding, "pid" | "started">, boolean | null, boolean, boolean][] = [
      ["matching", { pid: 42, started: "boot:100" }, false, true, false],
      ["replaced", { pid: 42, started: "boot:50" }, true, false, true],
      ["dead", { pid: 99, started: "boot:100" }, true, false, true],
      ["start-less live", { pid: 42 }, null, true, false],
      ["pid-less", {}, null, false, false],
    ];
    for (const [label, record, gone, running, pane] of cases) {
      expect([label, processGone(record, alive, start), processRunning(record, alive, start), paneOwnerGone(record, alive, start)]).toEqual([label, gone, running, pane]);
    }
  });

  test("a live process whose start can't be read keeps its seat, and nothing is typed into its pane", () => {
    const record = { pid: 42, started: "boot:100" };
    const alive = () => true;
    const start = () => null;
    expect([processGone(record, alive, start), processRunning(record, alive, start), paneOwnerGone(record, alive, start)]).toEqual([null, true, true]);
  });
});
