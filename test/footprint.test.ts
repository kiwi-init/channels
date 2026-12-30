import { listeningPorts, tcpListeners } from "../scripts/footprint.ts";
import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { brokenLaunchers, classify, cpuPct, endedAgentFiles, judge, kiwiBinaries, launcherTargets, parsePs, parseWin, pathLines, psSeconds, report, stateBytes } from "../scripts/footprint.ts";

const made: string[] = [];
const scratch = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kiwi-footprint-test-"));
  made.push(dir);
  return dir;
};

afterEach(() => {
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

test("a measure over its budget fails, one under its target passes clean, one in between is only off target", () => {
  const findings = judge(
    { a: 3, b: 1, c: 2, d: 50, missing: 9 },
    {
      budgets: {
        a: { max: 2, unit: "", what: "a" },
        b: { max: 2, target: 1, unit: "", what: "b" },
        c: { max: 2, target: 1, unit: "", what: "c" },
        d: { min: 100, max: 1000, unit: "MB", what: "d" },
        e: { max: 1, unit: "", what: "not measured" },
      },
    },
  );
  expect(findings.map((f) => [f.metric, f.over, f.offTarget])).toEqual([
    ["a", true, false],
    ["b", false, false],
    ["c", false, true],
    ["d", true, false],
  ]);
  const text = report(findings, ["two kiwi copies"], "");
  expect(text).toContain("**2 budgets broken.**");
  expect(text).toContain("- two kiwi copies");
});

test("processes are told apart by what they run", () => {
  expect(classify("/home/u/.kiwi/bin/kiwi", ["/home/u/.kiwi/bin/kiwi", "daemon"], "/stub")).toEqual({ kind: "kiwi", role: "daemon" });
  const pad = "/Applications/Channels.app/Contents/Frameworks/Electron Framework.framework/Helpers/chrome_crashpad_handler";
  expect(classify(pad, pad.split(" ").concat("--database=/x"), "/stub")).toEqual({ kind: "app", role: "app crashpad-handler" });
  expect(classify("/home/u/.kiwi/bin/kiwi", ["kiwi", "run", "--harness", "claude"], "/stub")).toEqual({ kind: "kiwi", role: "runner" });
  expect(classify("/data/bin/kiwi-2026.12.7 (deleted)", ["kiwi-2026.12.7", "hook", "listen"], "/stub")).toEqual({ kind: "kiwi", role: "hook" });
  expect(classify("/usr/bin/bun", ["bun", "/stub/claude", "-p"], "/stub")).toEqual({ kind: "harness", role: "harness" });
  expect(classify("/home/u/.kiwi/versions/2026.12.7/channels", ["/home/u/.kiwi/bin/channels", "daemon", "run"], "/stub")).toEqual({ kind: "kiwi", role: "daemon" });
  expect(classify("C:\\Users\\u\\.kiwi\\bin\\channels.exe", ["C:\\Users\\u\\.kiwi\\bin\\channels.exe", "daemon", "run"], "/stub")).toEqual({ kind: "kiwi", role: "daemon" });
  expect(classify("/tmp/x/channels", ["/tmp/x/channels --type=renderer --lang=en"], "/stub")).toEqual({ kind: "app", role: "app renderer" });
  expect(classify("/usr/bin/git", ["git", "status"], "/stub")).toEqual({ kind: "other", role: "git" });
});

test("a launcher that starts a file that is gone is found, a working one and a symlink to a real file are not", () => {
  const dir = scratch();
  const real = path.join(dir, "real-kiwi");
  fs.writeFileSync(real, "x");
  fs.writeFileSync(path.join(dir, "kiwi"), `#!/bin/sh\nbun='${real}'\ncli='${dir}/gone/kiwi.js'\nexec "$bun" "$cli" "$@"\n`);
  fs.writeFileSync(path.join(dir, "shim"), `#!/bin/sh\nexec ${real} "$@"\n`);
  fs.symlinkSync(path.join(dir, "nowhere"), path.join(dir, "dangling"));
  fs.symlinkSync(real, path.join(dir, "fine"));
  const broken = brokenLaunchers([dir, path.join(dir, "no-such-folder")]).sort();
  expect(broken).toEqual([`${dir}/dangling links to ${dir}/nowhere, which is gone`, `${dir}/kiwi starts ${dir}/gone/kiwi.js, which is gone`]);
  expect(launcherTargets("ELF binary")).toEqual([]);
});

test("copies of the kiwi binary are counted wherever they sit, small files and other names are not", () => {
  const home = scratch();
  for (const f of [".kiwi/bin/kiwi", ".local/share/app/bin/kiwi-2026.12.7"]) {
    fs.mkdirSync(path.dirname(path.join(home, f)), { recursive: true });
    fs.writeFileSync(path.join(home, f), Buffer.alloc(2 * 1024 * 1024), { mode: 0o755 });
  }
  fs.writeFileSync(path.join(home, ".kiwi/bin/kiwi.log"), "small", { mode: 0o755 });
  fs.writeFileSync(path.join(home, ".kiwi/bin/kiwi-data"), Buffer.alloc(2 * 1024 * 1024), { mode: 0o644 });
  expect(kiwiBinaries(home).sort()).toEqual([path.join(home, ".kiwi/bin/kiwi"), path.join(home, ".local/share/app/bin/kiwi-2026.12.7")]);
});

test("files an ended agent left in ~/.kiwi are found by its handle, a live agent's and lookalike names are not", () => {
  const kiwi = scratch();
  for (const f of [
    "agents/logs/eager-badger.log",
    "agents/logs/clever-fox.log",
    "identities/room/eager-badger.json",
    "cursors/ch-1/eager-badger",
    "cursors/ch-1/eager-badger.seen",
    "cursors/ch-1/eager-badgers",
    "doc-wakes/ch-1/eager-badger/x",
  ]) {
    fs.mkdirSync(path.dirname(path.join(kiwi, f)), { recursive: true });
    fs.writeFileSync(path.join(kiwi, f), "x");
  }
  expect(endedAgentFiles(kiwi, ["eager-badger"]).map((f) => path.relative(kiwi, f))).toEqual([
    "agents/logs/eager-badger.log",
    "cursors/ch-1/eager-badger",
    "cursors/ch-1/eager-badger.seen",
    "doc-wakes/ch-1/eager-badger",
    "identities/room/eager-badger.json",
  ]);
  expect(endedAgentFiles(kiwi, [])).toEqual([]);
});

test("PATH lines for ~/.kiwi/bin are counted per profile, comments aside", () => {
  const home = scratch();
  fs.writeFileSync(path.join(home, ".bashrc"), '# Added by the Channels app: it keeps ~/.kiwi/bin current.\nexport PATH="$HOME/.kiwi/bin:$PATH"\nexport PATH="$HOME/.kiwi/bin:$PATH"\n');
  fs.writeFileSync(path.join(home, ".profile"), "export EDITOR=vi\n");
  expect(pathLines(home)).toEqual({ ".bashrc": 2 });
});

test("macOS ps rows become processes: CPU time, age, app helpers with spaces in their names, and whose they are", () => {
  expect([psSeconds("0:01.50"), psSeconds("01:02:03"), psSeconds("2-00:00:10")]).toEqual([1.5, 3723, 172_810]);
  const root = "/tmp/kiwi-footprint-x";
  const out = [
    `  101     1  90000   0:02.00    05:00 ${root}/home/Applications/Channels.app/Contents/MacOS/Channels`,
    `  102   101  120000   0:01.00    04:59 ${root}/home/Applications/Channels.app/Contents/Frameworks/Channels Helper (Renderer).app/Contents/MacOS/Channels Helper (Renderer) --type=renderer --lang=en`,
    `  103     1  80000   0:00.50    04:58 ${root}/home/.kiwi/bin/kiwi daemon`,
    `  104   103  1000   0:00.01    00:01 /usr/bin/git worktree add`,
    `  105     1  5000   0:09.00    10:00 /usr/bin/someone-else`,
  ].join("\n");
  const all = parsePs(out, root, `${root}/harness-bin`);
  expect([...all.values()].map((p) => [p.pid, p.kind, p.role, p.mine])).toEqual([
    [101, "app", "app main", true],
    [102, "app", "app renderer", true],
    [103, "kiwi", "daemon", true],
    [104, "other", "git", false],
    [105, "other", "someone-else", false],
  ]);
  expect(all.get(103)!.ticks).toBe(50);
  expect(all.get(102)!.ageS).toBe(299);
});

test("kiwi's own state leaves out its binaries, wherever the versioned install keeps them", () => {
  const home = scratch();
  fs.mkdirSync(path.join(home, "versions", "2026.12.7"), { recursive: true });
  fs.mkdirSync(path.join(home, "bin"));
  fs.writeFileSync(path.join(home, "versions", "2026.12.7", "kiwi"), Buffer.alloc(4 * 1024 * 1024, 1), { mode: 0o755 });
  fs.symlinkSync(path.join(home, "versions", "2026.12.7", "kiwi"), path.join(home, "bin", "kiwi"));
  fs.writeFileSync(path.join(home, "config.json"), Buffer.alloc(64 * 1024, 1));
  const state = stateBytes(home);
  expect(state).toBeGreaterThanOrEqual(64 * 1024);
  expect(state).toBeLessThan(1024 * 1024);
});

test("the Rust CLI's binary, named channels, is left out of kiwi's state too", () => {
  const home = scratch();
  fs.mkdirSync(path.join(home, "versions", "2026.12.7"), { recursive: true });
  fs.writeFileSync(path.join(home, "versions", "2026.12.7", "channels"), Buffer.alloc(4 * 1024 * 1024, 1), { mode: 0o755 });
  fs.writeFileSync(path.join(home, "config.json"), Buffer.alloc(64 * 1024, 1));
  expect(stateBytes(home)).toBeLessThan(1024 * 1024);
});

test("a budget can hold a different ceiling on one platform", () => {
  const budgets = { budgets: { rss: { max: 100, platform: { darwin: 150 }, unit: "MB", what: "rss" } } };
  expect(judge({ rss: 120 }, budgets, "linux")[0]!.over).toBe(true);
  expect(judge({ rss: 120 }, budgets, "darwin")[0]!.over).toBe(false);
});

test("Windows process rows become processes: the quoted program, its CPU time in 100 ns units, and whose they are", () => {
  const root = "C:\\Users\\runner\\AppData\\Local\\Temp\\kiwi-footprint-x";
  const rows = [
    {
      ProcessId: 10,
      ParentProcessId: 1,
      CommandLine: `"${root}\\home\\.kiwi\\bin\\kiwi.exe" daemon`,
      ExecutablePath: `${root}\\home\\.kiwi\\bin\\kiwi.exe`,
      WorkingSetSize: 80 * 1024 * 1024,
      KernelModeTime: 5_000_000,
      UserModeTime: 5_000_000,
      CreationDate: "/Date(1000000)/",
    },
    {
      ProcessId: 11,
      ParentProcessId: 12,
      CommandLine: `"C:\\Program Files\\Git\\cmd\\git.exe" worktree add`,
      ExecutablePath: "C:\\Program Files\\Git\\cmd\\git.exe",
      WorkingSetSize: 1024,
      KernelModeTime: 0,
      UserModeTime: 0,
      CreationDate: null,
    },
    {
      ProcessId: 12,
      ParentProcessId: 1,
      CommandLine: `"${root.toUpperCase()}\\HOME\\APPDATA\\LOCAL\\PROGRAMS\\CHANNELS\\CHANNELS.EXE" --type=renderer`,
      ExecutablePath: null,
      WorkingSetSize: 2048,
      KernelModeTime: 0,
      UserModeTime: 0,
      CreationDate: null,
    },
  ];
  const all = parseWin(JSON.stringify(rows), root, `${root}\\harness-bin`, 61_000_000);
  expect([...all.values()].map((p) => [p.pid, p.kind, p.role, p.mine])).toEqual([
    [10, "kiwi", "daemon", true],
    [11, "other", "git.exe", false],
    [12, "app", "app renderer", true],
  ]);
  expect(all.get(10)!.ticks).toBe(100);
  expect(all.get(10)!.ageS).toBe(60_000);
  expect(all.get(10)!.rssKb).toBe(80 * 1024);
  expect(parseWin(JSON.stringify(rows[0]), root, "").size).toBe(1);
});

test("listening TCP sockets are read from /proc/net/tcp by inode, other states are not", () => {
  const table = [
    "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
    "   0: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 4242 1 0000000000000000 100 0 0 10 0",
    "   1: 0100007F:A1B2 0100007F:1F90 01 00000000:00000000 00:00000000 00000000     0        0 4343 1 0000000000000000 20 4 30 10 -1",
  ].join("\n");
  expect([...listeningPorts(table)]).toEqual([["4242", 8080]]);
  expect(listeningPorts("")).toEqual(new Map());
});

test.skipIf(process.platform === "win32")("a process that listens on TCP is caught, and one that doesn't is not", () => {
  expect(tcpListeners([process.pid])).toEqual([]);
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
  try {
    expect(tcpListeners([process.pid])).toEqual([`${process.pid} ${process.platform === "darwin" ? `127.0.0.1:${server.port}` : `:${server.port}`}`]);
  } finally {
    server.stop(true);
  }
});

test("cpuPct measures delta CPU across a kind or role over the elapsed window", () => {
  const mk = (pid: number, kind: "app" | "kiwi", role: string, ticks: number) => ({
    pid,
    ppid: 1,
    exe: role,
    argv: [role],
    rssKb: 1024,
    ticks,
    ageS: 60,
    kind,
    role,
  });
  const before = new Map([
    [1, mk(1, "app", "app main", 100)],
    [2, mk(2, "app", "app gpu", 200)],
    [3, mk(3, "kiwi", "daemon", 50)],
  ]);
  const after = [mk(1, "app", "app main", 130), mk(2, "app", "app gpu", 320), mk(3, "kiwi", "daemon", 110)];
  expect(cpuPct(before, after, 10_000, "app")).toBe(15);
  expect(cpuPct(before, after, 10_000, "kiwi", "daemon")).toBe(6);
  expect(cpuPct(before, after, 0, "app")).toBe(0);
});
