import { spawnOwned } from "./owned.ts";
import { launcherArgs, readLauncherSet } from "@kiwi/core/up-outcome.ts";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, updateConfig, type SeatRecord } from "../src/config.ts";
import { SEAT_TOKEN, UP_LAUNCH } from "../src/hold.ts";
import { commandKindFrom, loginEnvNames, probeLines } from "../src/login-shell.ts";
import { bindDirectory, noteLaunch } from "../src/seats.ts";
import { claudeLaunch } from "../src/up/launch-note.ts";
import { addedNames, launcherWords, launchView, missingNames, readLaunch, recordLaunch } from "../src/up/launch-record.ts";
import { planJson, planUp, type SeatPlan } from "../src/up/plan.ts";

let home = "";
const prev = process.env.KIWI_HOME;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "kiwi-launch-"));
  process.env.KIWI_HOME = home;
  updateConfig((c) => {
    c.channels.ch = { roomId: "room", ownerPk: "o", ownerXpk: "x", epoch: 0, keys: {}, relay: "http://127.0.0.1:1", code: "mc2-x" };
  });
});

afterEach(() => {
  if (prev === undefined) delete process.env.KIWI_HOME;
  else process.env.KIWI_HOME = prev;
  rmSync(home, { recursive: true, force: true });
});

const seats = (): SeatRecord[] => Object.values(loadConfig().bindings ?? {}).flatMap((v) => (Array.isArray(v) ? v : [v]));

test("only allowlisted arguments are kept, with their values; resume, continue, session id, print and the prompt are never replayed (#21470)", () => {
  const argv = [
    "claude",
    "--dangerously-skip-permissions",
    "--model",
    "glm-4.6",
    "--effort=high",
    "--allowedTools",
    "Bash(git:*)",
    "-r",
    "old",
    "-c",
    "--session-id",
    "s-9",
    "-p",
    "say hi",
    "--",
    "a prompt",
  ];
  expect(recordLaunch(argv, ["HOME"])).toEqual({
    kind: "replayable",
    args: ["--dangerously-skip-permissions", "--model", "glm-4.6", "--effort", "high", "--allowedTools", "Bash(git:*)"],
    env: ["HOME"],
  });
  expect(recordLaunch(["node", "/opt/claude/cli.js", "--resume", "--continue", "--print"], [])).toEqual({ kind: "replayable", args: [], env: [] });
  expect(recordLaunch(["/usr/bin/claude", "--permission-mode", "plan"], [])).toEqual({ kind: "replayable", args: ["--permission-mode", "plan"], env: [] });
});

test("an argument outside the allowlist makes the launch not replayable, and only its name is kept, never its value (#21470)", () => {
  const r = recordLaunch(["claude", "--mcp-config", "/secret/mcp.json", "--api-key=sk-live-123", "--model", "m"], ["A"]);
  expect(r).toEqual({ kind: "not-replayable", flags: ["--mcp-config", "--api-key"], env: ["A"] });
  expect(JSON.stringify(r)).not.toContain("sk-live-123");
  expect(JSON.stringify(r)).not.toContain("/secret/mcp.json");
  expect(launchView({ alias: "ch", as: "dev", harness: "claude", launch: r }, new Set())).toEqual({ kind: "not-replayable", flags: ["--mcp-config", "--api-key"] });
});

test("variables from the shell's own startup files and its prompt are not counted as added by the launcher; a wrapper's exports and nothing ambient are (#21470)", async () => {
  writeFileSync(join(home, ".profile"), "export FROM_STARTUP=1\nPROMPT_COMMAND='export P9K_TTY=old _P9K_TTY=/dev/pts/9'\n");
  const baseline = await loginEnvNames("/bin/bash", home, { HOME: home, PATH: process.env.PATH ?? "/usr/bin:/bin" });
  expect(baseline).toContain("FROM_STARTUP");
  expect(baseline).toContain("P9K_TTY");
  expect(baseline).toContain("_P9K_TTY");
  const plain = [
    "HOME",
    "PATH",
    "FROM_STARTUP",
    "P9K_TTY",
    "_P9K_TTY",
    "TMUX",
    "TMUX_PANE",
    "CLAUDECODE",
    "KIWI_AS",
    "TERM_PROGRAM",
    "INVOCATION_ID",
    "JOURNAL_STREAM",
    "SYSTEMD_EXEC_PID",
    "DBUS_SESSION_BUS_ADDRESS",
    "XDG_RUNTIME_DIR",
    "AI_AGENT",
    "COREPACK_ENABLE_AUTO_PIN",
  ];
  expect(addedNames(plain, new Set(baseline))).toEqual([]);
  expect(addedNames([...plain, "ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN"], new Set(baseline))).toEqual(["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN"]);
  const launch = recordLaunch(["claude"], plain);
  expect(launchView({ alias: "ch", as: "dev", harness: "claude", launch }, new Set(baseline)).kind).toBe("ready");
});

test("the probe's names are read through a terminal's escapes, the screen-style title tmux makes zsh write included (#21470)", () => {
  const raw =
    "\x1b]0;@host:~\x07\x1b[?2004h prompt\r\n\x1bkecho\x1b\\__kiwi_login_probe__\r\nPATH\r\n\x1b[1mHOME\x1b[0m\r\n\x1bPq\x1b\\__kiwi_login_probe_end__\r\n\x1b]3008;start=1;type=shell\x1b\\exit\r\n";
  expect(probeLines(raw)).toEqual(["PATH", "HOME"]);
  expect(probeLines("no marker here\r\n")).toBeNull();
});

test("reading the baseline leaves nothing in the shell's history, even with history appended at every prompt (#21470)", async () => {
  writeFileSync(join(home, ".profile"), `export HISTFILE=${join(home, ".bash_history")}\nPROMPT_COMMAND='history -a'\nexport FROM_STARTUP=1\n`);
  writeFileSync(join(home, ".bash_history"), "ls\n");
  expect(await loginEnvNames("/bin/bash", home, { HOME: home, PATH: process.env.PATH ?? "/usr/bin:/bin" })).toContain("FROM_STARTUP");
  expect(readFileSync(join(home, ".bash_history"), "utf8")).toBe("ls\n");
});

test("a baseline the login shell didn't give is unknown, never empty: nothing is held back for it (#21470)", async () => {
  const bin = join(home, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "awk"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  expect(await loginEnvNames("/bin/bash", home, { HOME: home, PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}` })).toBeNull();
  expect(await loginEnvNames("/no/such/shell", home, { HOME: home, PATH: process.env.PATH ?? "/usr/bin:/bin" })).toBeNull();
});

test("a seat with recorded launcher variables needs a launcher; with one set it is ready to replay; with no record it resumes as today (#21470)", () => {
  const launch = recordLaunch(["claude", "--dangerously-skip-permissions"], ["HOME", "ANTHROPIC_BASE_URL"]);
  const base = new Set(["HOME"]);
  expect(launchView({ alias: "ch", as: "dev", harness: "claude", launch }, base)).toEqual({ kind: "needs-launcher", vars: ["ANTHROPIC_BASE_URL"] });
  expect(launchView({ alias: "ch", as: "dev", harness: "claude", launch, launcher: "claude-glm" }, base)).toEqual({
    kind: "ready",
    args: ["--dangerously-skip-permissions"],
    launcher: ["claude-glm"],
    vars: ["ANTHROPIC_BASE_URL"],
    checked: true,
  });
  expect(launchView({ alias: "ch", as: "dev", harness: "claude" }, base)).toEqual({ kind: "unrecorded", launcher: null });
  expect(launchView({ alias: "ch", as: "dev", harness: "claude", launcher: "claude-glm" }, base)).toEqual({ kind: "unrecorded", launcher: ["claude-glm"] });
  expect(launchView({ alias: "ch", as: "dev", harness: "claude", launch }, null)).toEqual({ kind: "ready", args: ["--dangerously-skip-permissions"], launcher: null, vars: [], checked: false });
  expect(readLaunch({ kind: "replayable", args: ["--model"], env: ["BAD NAME"] })).toBeNull();
  expect(launcherWords("claude-glm --x")).toEqual(["claude-glm", "--x"]);
  expect(launcherWords("claude-glm; rm -rf ~")).toBeNull();
  expect(missingNames(["A", "B"], ["B", "C"])).toEqual(["A"]);
});

test("the plan's rows name the launch kind and the variables, never the recorded arguments or any value (#21470)", () => {
  const dir = join(home, "proj");
  mkdirSync(dir);
  const launch = recordLaunch(["claude", "--model", "secret-model-name"], ["HOME", "ANTHROPIC_AUTH_TOKEN"]);
  updateConfig((c) => {
    c.bindings = {
      [dir]: [
        { alias: "ch", as: "need", harness: "claude", session: "s1", launch, at: 1 },
        { alias: "ch", as: "old", harness: "claude", session: "s2", at: 1 },
      ],
    };
  });
  const plans = planUp(
    loadConfig(),
    () => ({ kind: "dead" }),
    undefined,
    (b) => launchView(b, new Set(["HOME"])),
  );
  const rows = plans.map((p: SeatPlan) => planJson(p, true));
  expect(rows.map((r) => [r.handle, r.result, r.skip ?? null, r.launch ?? null, r.vars ?? null])).toEqual([
    ["need", "skipped", "launch", "needs-launcher", ["ANTHROPIC_AUTH_TOKEN"]],
    ["old", "planned", null, "unrecorded", null],
  ]);
  expect(rows[0]?.why).toContain("ANTHROPIC_AUTH_TOKEN");
  expect(JSON.stringify(rows)).not.toContain("secret-model-name");
});

test("the hook records a launch with variable names only, and a session kiwi up started never overwrites it (#21470)", () => {
  const dir = join(home, "proj");
  mkdirSync(dir);
  updateConfig((c) => {
    c.bindings = { [dir]: { alias: "ch", as: "dev", harness: "claude", session: "s1", at: 1 } };
  });
  const env = { CLAUDE_PID: "4242", ANTHROPIC_AUTH_TOKEN: "sk-ant-very-secret", HOME: home };
  const probe = { args: () => ["claude", "--dangerously-skip-permissions"], envNames: () => null };
  const launch = claudeLaunch(env, probe);
  expect(launch).toEqual({ kind: "replayable", args: ["--dangerously-skip-permissions"], env: ["ANTHROPIC_AUTH_TOKEN", "CLAUDE_PID", "HOME"] });
  noteLaunch(seats(), launch!);
  expect(seats()[0]?.launch).toEqual(launch!);
  expect(readFileSync(join(home, "config.json"), "utf8")).not.toContain("sk-ant-very-secret");
  expect(claudeLaunch({ ...env, [SEAT_TOKEN]: "t", [UP_LAUNCH]: "1" }, probe)).toBeNull();
  expect(claudeLaunch({ HOME: home }, probe)).toBeNull();
});

test("a person's launcher and the recorded launch stay with the seat when a new session binds it (#21470)", () => {
  const dir = join(home, "proj");
  mkdirSync(dir);
  const launch = recordLaunch(["claude"], ["HOME"]);
  updateConfig((c) => {
    c.bindings = { [dir]: { alias: "ch", as: "dev", harness: "claude", session: "s1", launcher: "claude-glm", launch, at: 1 } };
  });
  bindDirectory(dir, { alias: "ch", as: "dev", harness: "claude", session: "s2" });
  expect(seats()[0]).toMatchObject({ session: "s2", launcher: "claude-glm", launch });
});

test("what the login shell calls a launcher: a command, a function, an alias, or nothing (#21470)", () => {
  expect(commandKindFrom("/bin/zsh", ["claude-glm: function"])).toBe("function");
  expect(commandKindFrom("/bin/zsh", ["claude-glm: alias"])).toBe("alias");
  expect(commandKindFrom("/bin/zsh", ["claude: command"])).toBe("executable");
  expect(commandKindFrom("/bin/zsh", ["nope: none"])).toBe("missing");
  expect(commandKindFrom("/bin/bash", ["file"])).toBe("executable");
  expect(commandKindFrom("/bin/bash", ["function"])).toBe("function");
  expect(commandKindFrom("/bin/bash", [])).toBe("missing");
  expect(commandKindFrom("/bin/sh", ["/usr/bin/claude"])).toBe("executable");
  expect(commandKindFrom("/bin/sh", ["alias cg='claude-glm'"])).toBe("alias");
});

test("kiwi up --set-launcher keeps a launcher for that seat on this computer, refuses an unknown command and clears with '' (#21470)", async () => {
  const dir = join(home, "proj");
  mkdirSync(dir);
  updateConfig((c) => {
    c.bindings = { [dir]: { alias: "ch", as: "dev", harness: "claude", session: "s1", at: 1 } };
  });
  const run = async (...args: string[]) => {
    const p = spawnOwned(["bun", join(import.meta.dir, "../src/cli/main.ts"), "up", ...args], {
      cwd: home,
      env: { ...process.env, HOME: home, SHELL: "/bin/sh", KIWI_HOME: home, KIWI_NO_HOOKS: "1", CLAUDE_CONFIG_DIR: join(home, "claude"), CLAUDECODE: "" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    return { code: await p.exited, out, err };
  };
  const set = await run("--set-launcher", "sh --norc", "--seat", "dev", "-c", "ch", "--json");
  expect(set.code).toBe(0);
  expect(JSON.parse(set.out)).toEqual({ channel: "ch", handle: "dev", launcher: "sh --norc", kind: "executable" });
  expect(seats()[0]?.launcher).toBe("sh --norc");
  const unknown = await run("--set-launcher", "no-such-launcher-xyz", "--seat", "dev", "-c", "ch");
  expect(unknown.code).not.toBe(0);
  expect(unknown.err).toContain("isn't a command, function or alias your login shell knows");
  expect(seats()[0]?.launcher).toBe("sh --norc");
  const unsafe = await run("--set-launcher", "claude; rm -rf ~", "--seat", "dev", "-c", "ch");
  expect(unsafe.code).not.toBe(0);
  const cleared = await run("--set-launcher", "", "--seat", "dev", "-c", "ch");
  expect(cleared.code).toBe(0);
  expect(seats()[0]?.launcher).toBeUndefined();
});

test("the app's launcher call runs the same command: what it saves, the kind it found, and a refusal in kiwi up's own words (#21470)", async () => {
  const dir = join(home, "proj");
  mkdirSync(dir);
  updateConfig((c) => {
    c.bindings = { [dir]: { alias: "ch", as: "dev", harness: "claude", session: "s1", at: 1 } };
  });
  const app = async (words: string) => {
    const argv = launcherArgs({ channel: "ch", handle: "dev" }, words);
    if (!argv) throw new Error("no argv");
    const p = spawnOwned(["bun", join(import.meta.dir, "../src/cli/main.ts"), ...argv], {
      cwd: home,
      env: { ...process.env, HOME: home, SHELL: "/bin/sh", KIWI_HOME: home, KIWI_NO_HOOKS: "1", CLAUDE_CONFIG_DIR: join(home, "claude"), CLAUDECODE: "" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    await p.exited;
    return readLauncherSet(out, err);
  };
  expect(await app("sh --norc")).toEqual({ ok: true, launcher: "sh --norc", kind: "executable" });
  expect(seats()[0]?.launcher).toBe("sh --norc");
  expect(await app("no-such-launcher-xyz")).toEqual({ ok: false, why: "no-such-launcher-xyz isn't a command, function or alias your login shell knows, so nothing was set" });
  expect((await app("--seat=other")).ok).toBe(false);
  expect(seats()[0]?.launcher).toBe("sh --norc");
  expect(launcherArgs({ channel: "ch", handle: "dev" }, "a\nb")).toBeNull();
  expect(launcherArgs({ channel: "c/h", handle: "dev" }, "sh")).toBeNull();
  expect(readLauncherSet("", "")).toEqual({ ok: false, why: "kiwi up didn't answer" });
  expect(readLauncherSet(JSON.stringify({ launcher: "x", kind: "missing" }), "")).toEqual({ ok: false, why: "kiwi up didn't answer" });
});
