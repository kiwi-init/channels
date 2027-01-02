import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

import { peekInvite } from "@kiwi/core/invite.ts";
import { personaOf } from "@kiwi/core/personality.ts";
import { PRESETS } from "@kiwi/core/presets.ts";
import { homeKeychain } from "../desktop/scripts/eb-home-keychain.ts";
import { startRelay } from "../src/relay/bun.ts";
import { appDataBytes, appDataDirs } from "./footprint-app-data.ts";
import { VERSION } from "../src/version.ts";
import { setupChannel } from "../test/owner.ts";
import { logFiles } from "./footprint-logs.ts";
import { ownSession } from "./footprint-session.ts";
import { NO_HOME } from "../test/kiwi-home.ts";

export interface Budget {
  min?: number;
  max: number;
  platform?: Partial<Record<NodeJS.Platform, number>>;
  target?: number;
  unit: string;
  what: string;
  owner?: string;
}

export interface Budgets {
  budgets: Record<string, Budget>;
}

export interface Finding {
  metric: string;
  value: number;
  budget: Budget;
  over: boolean;
  offTarget: boolean;
}

export interface Proc {
  pid: number;
  ppid: number;
  exe: string;
  argv: string[];
  rssKb: number;
  ticks: number;
  ageS: number;
  kind: "kiwi" | "app" | "harness" | "other";
  role: string;
}

const MB = 1024 * 1024;
const TICK = 100;

export function judge(measured: Record<string, number>, budgets: Budgets, platform: NodeJS.Platform = process.platform): Finding[] {
  return Object.entries(budgets.budgets).flatMap(([metric, base]) => {
    const value = measured[metric];
    if (value === undefined) return [];
    const budget = { ...base, max: base.platform?.[platform] ?? base.max };
    return [{ metric, value, budget, over: value > budget.max || (budget.min !== undefined && value < budget.min), offTarget: budget.target !== undefined && value > budget.target }];
  });
}

export function classify(exe: string, argv: readonly string[], stubDir: string): Pick<Proc, "kind" | "role"> {
  const cmd = argv.join(" ");
  if (stubDir && cmd.includes(stubDir)) return { kind: "harness", role: "harness" };
  const leaf = (file: string): string => file.split(/[\\/]/).pop() ?? "";
  const base = leaf(exe.replace(/ \(deleted\)$/, ""));
  const first = leaf(argv[0] ?? "");
  // The app's own program is called channels too: the CLI is the one that runs from kiwi's home.
  const cli = [exe, argv[0] ?? ""].some((file) => /[\\/]\.(kiwi|channels)[\\/](bin|versions[\\/][^\\/]+)[\\/](channels|chn)(\.exe)?( \(deleted\))?$/i.test(file));
  if (cli || /^kiwi/i.test(base) || /^kiwi/i.test(first)) {
    const verb = argv.slice(1).find((a) => !a.startsWith("-")) ?? "cli";
    return { kind: "kiwi", role: verb === "daemon" ? "daemon" : verb === "run" ? "runner" : verb === "hook" ? "hook" : verb === "listen" ? "listen" : verb };
  }
  if (/^(channels|channels\.exe|chrome_crashpad_handler)$/i.test(base || first) || cmd.includes("Channels.app/Contents/") || /\.AppImage$/.test(base) || /\.AppImage$/.test(first)) {
    const type = /--type=(\S+)/.exec(cmd)?.[1] ?? (/chrome_crashpad_handler/i.test(`${exe} ${cmd}`) ? "crashpad-handler" : undefined);
    return { kind: "app", role: type ? `app ${type}` : "app main" };
  }
  return { kind: "other", role: base || first };
}

function readText(file: string): string {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    // The process ended between listing /proc and reading it.
    return "";
  }
}

type Seen = Proc & { mine: boolean };

function theirs(all: Map<number, Seen>): Proc[] {
  const mine = (p: Seen, depth = 0): boolean => {
    if (p.mine) return true;
    const parent = all.get(p.ppid);
    return !!parent && depth < 32 && mine(parent, depth + 1);
  };
  return [...all.values()]
    .filter((p) => mine(p) && !(p.kind === "other" && /^(Xvfb|xvfb-run|xauth|dbus-daemon|dbus-run-session|gnome-keyring-d)/.test(p.role)))
    .map((p) => (p.kind === "other" && all.get(p.ppid)?.kind === "app" ? { ...p, kind: "app" as const, role: `app ${p.role}` } : p));
}

export function psSeconds(text: string): number {
  const [days, rest] = text.includes("-") ? [Number(text.split("-")[0]), text.split("-")[1]!] : [0, text];
  return days * 86_400 + rest.split(":").reduce((sum, part) => sum * 60 + Number(part), 0);
}

export function parsePs(out: string, root: string, stubDir: string): Map<number, Seen> {
  const all = new Map<number, Seen>();
  for (const line of out.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    if (pid === process.pid) continue;
    const command = m[6]!;
    const app = /^(.*?\.app\/Contents\/[^ ]*(?: [^-][^ ]*)*?)(?: --|$)/.exec(command)?.[1];
    const argv = app ? [app, ...command.slice(app.length).trim().split(/\s+/).filter(Boolean)] : command.split(/\s+/);
    const { kind, role } = classify(argv[0] ?? "", argv, stubDir);
    all.set(pid, {
      pid,
      ppid: Number(m[2]),
      exe: argv[0] ?? "",
      argv,
      rssKb: Number(m[3]),
      ticks: Math.round(psSeconds(m[4]!) * TICK),
      ageS: Math.round(psSeconds(m[5]!)),
      kind,
      role,
      mine: command.includes(root),
    });
  }
  return all;
}

interface WinRow {
  ProcessId: number;
  ParentProcessId: number;
  CommandLine: string | null;
  ExecutablePath: string | null;
  WorkingSetSize: number;
  KernelModeTime: number;
  UserModeTime: number;
  CreationDate: string | null;
}

export function parseWin(json: string, root: string, stubDir: string, now: number = Date.now()): Map<number, Seen> {
  const all = new Map<number, Seen>();
  const parsed = JSON.parse(json || "[]") as WinRow | WinRow[];
  const lower = root.toLowerCase();
  for (const row of Array.isArray(parsed) ? parsed : [parsed]) {
    if (row.ProcessId === process.pid) continue;
    const exe = row.ExecutablePath ?? "";
    const command = row.CommandLine ?? exe;
    const rest = command.startsWith('"') ? command.slice(command.indexOf('"', 1) + 1) : command.slice(command.split(" ")[0]!.length);
    const argv = [exe || command.split(" ")[0]!.replaceAll('"', ""), ...rest.trim().split(/\s+/).filter(Boolean)];
    const { kind, role } = classify(exe, argv, stubDir);
    const born = /\/Date\((\d+)\)\//.exec(row.CreationDate ?? "")?.[1];
    all.set(row.ProcessId, {
      pid: row.ProcessId,
      ppid: row.ParentProcessId,
      exe,
      argv,
      rssKb: Math.round(row.WorkingSetSize / 1024),
      ticks: Math.round(((row.KernelModeTime + row.UserModeTime) / 1e7) * TICK),
      ageS: born ? Math.round((now - Number(born)) / 1000) : 0,
      kind,
      role,
      mine: command.toLowerCase().includes(lower) || exe.toLowerCase().includes(lower),
    });
  }
  return all;
}

export async function scan(home: string, stubDir: string, root: string = path.dirname(home)): Promise<Proc[]> {
  if (process.platform === "win32") {
    const ps = Bun.spawn(
      [
        "powershell",
        "-NoProfile",
        "-Command",
        "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine,ExecutablePath,WorkingSetSize,KernelModeTime,UserModeTime,CreationDate | ConvertTo-Json -Compress",
      ],
      { stdout: "pipe", stderr: "ignore" },
    );
    return theirs(parseWin(await new Response(ps.stdout).text(), root, stubDir));
  }
  if (process.platform === "darwin") {
    const ps = spawnSync("ps", ["-axww", "-o", "pid=,ppid=,rss=,time=,etime=,command="], { encoding: "utf8" });
    return theirs(parsePs(ps.stdout ?? "", root, stubDir));
  }
  const mark = `HOME=${home}\0`;
  const boot = Number(readText("/proc/uptime").split(" ")[0]) * TICK;
  const all = new Map<number, Seen>();
  for (const name of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid === process.pid) continue;
    const stat = readText(`/proc/${pid}/stat`);
    const after = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (!stat || after[0] === "Z") continue;
    const argv = readText(`/proc/${pid}/cmdline`).split("\0").filter(Boolean);
    let exe = "";
    try {
      exe = fs.readlinkSync(`/proc/${pid}/exe`);
    } catch {
      // A kernel thread or another user's process has no readable exe link; argv still names it.
    }
    const rss = /VmRSS:\s+(\d+)/.exec(readText(`/proc/${pid}/status`));
    const { kind, role } = classify(exe, argv, stubDir);
    all.set(pid, {
      pid,
      ppid: Number(after[1]),
      exe,
      argv,
      rssKb: rss ? Number(rss[1]) : 0,
      ticks: Number(after[11]) + Number(after[12]),
      ageS: Math.round((boot - Number(after[19])) / TICK),
      kind,
      role,
      mine: `${readText(`/proc/${pid}/environ`)}\0`.includes(mark),
    });
  }
  return theirs(all);
}

function names(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    // Not a folder, unreadable, or gone: nothing to walk.
    return [];
  }
}

function linkedAgain(st: fs.Stats, seen: Set<string>): boolean {
  if (st.nlink < 2) return false;
  const key = `${st.dev}:${st.ino}`;
  if (seen.has(key)) return true;
  seen.add(key);
  return false;
}

export function diskBytes(dir: string, skip: readonly string[] = [], seen: Set<string> = new Set()): number {
  let total = 0;
  let st: fs.Stats;
  try {
    st = fs.lstatSync(dir);
  } catch {
    // Gone while walking: it holds nothing.
    return 0;
  }
  if (!st.isDirectory()) return linkedAgain(st, seen) ? 0 : st.blocks * 512;
  total += st.blocks * 512;
  for (const name of names(dir)) {
    const full = path.join(dir, name);
    if (skip.includes(full)) continue;
    total += diskBytes(full, skip, seen);
  }
  return total;
}

export function appLogErrors(dir: string, skip: readonly string[] = []): string[] {
  const found: string[] = [];
  const walk = (d: string, depth: number): void => {
    for (const name of names(d)) {
      const full = path.join(d, name);
      if (skip.includes(full)) continue;
      if (path.basename(d) === "logs" && /^main\.log(\.1)?$/.test(name)) {
        found.push(
          ...readText(full)
            .split("\n")
            .flatMap((l) => (/^\d{4}-\d\d-\d\dT[\d:.]+Z /.test(l) ? [l.slice(l.indexOf(" ") + 1)] : [])),
        );
      } else if (depth > 0 && fs.lstatSync(full, { throwIfNoEntry: false })?.isDirectory()) walk(full, depth - 1);
    }
  };
  walk(dir, 7);
  return found;
}

export function stateBytes(kiwiHome: string): number {
  return Math.max(0, diskBytes(kiwiHome) - kiwiBinaries(kiwiHome).reduce((sum, file) => sum + (fs.lstatSync(file, { throwIfNoEntry: false })?.blocks ?? 0) * 512, 0));
}

export function daemonLogErrors(kiwiHome: string): string[] {
  return ["daemon.log.1", "daemon.log"].flatMap((name) =>
    readText(path.join(kiwiHome, name))
      .split("\n")
      .filter((l) => l.startsWith("kiwi: ")),
  );
}

export function biggest(dir: string, depth: number, skip: readonly string[] = []): { path: string; bytes: number }[] {
  const rows: { path: string; bytes: number }[] = [];
  const walk = (d: string, left: number): void => {
    for (const name of names(d)) {
      const full = path.join(d, name);
      if (skip.includes(full)) continue;
      const bytes = diskBytes(full, skip);
      rows.push({ path: full, bytes });
      if (left > 1 && fs.lstatSync(full, { throwIfNoEntry: false })?.isDirectory()) walk(full, left - 1);
    }
  };
  walk(dir, depth);
  return rows.sort((a, b) => b.bytes - a.bytes);
}

export function kiwiBinaries(dir: string, skip: readonly string[] = []): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const walk = (d: string): void => {
    for (const name of names(d)) {
      const full = path.join(d, name);
      const st = fs.lstatSync(full, { throwIfNoEntry: false });
      if (!st || skip.includes(full)) continue;
      if (st.isDirectory()) walk(full);
      else if (st.isFile() && /^(kiwi|channels|chn)/.test(name) && st.size > MB && (process.platform === "win32" ? name.endsWith(".exe") : st.mode & 0o111) && !linkedAgain(st, seen)) found.push(full);
    }
  };
  walk(dir);
  return found;
}

export function endedAgentFiles(kiwiHome: string, handles: readonly string[]): string[] {
  if (!handles.length) return [];
  const found: string[] = [];
  const ours = (name: string): boolean => handles.some((h) => name === h || name.startsWith(`${h}.`));
  const walk = (d: string): void => {
    for (const name of names(d)) {
      const full = path.join(d, name);
      const st = fs.lstatSync(full, { throwIfNoEntry: false });
      if (!st) continue;
      if (st.isDirectory()) {
        if (ours(name)) found.push(full);
        else walk(full);
      } else if (ours(name)) found.push(full);
    }
  };
  walk(kiwiHome);
  return found.sort();
}

export function launcherTargets(text: string): string[] {
  if (!text.startsWith("#!")) return [];
  const found = new Set<string>();
  for (const m of text.matchAll(/(?:^|\s)(?:exec|bun=|cli=)\s*'?"?(\/[^'"\s]+)/gm)) found.add(m[1]!);
  return [...found];
}

export function brokenLaunchers(dirs: readonly string[]): string[] {
  const problems: string[] = [];
  for (const dir of dirs) {
    for (const name of names(dir)) {
      const file = path.join(dir, name);
      const link = fs.lstatSync(file);
      if (link.isSymbolicLink() && !fs.existsSync(file)) {
        problems.push(`${file} links to ${fs.readlinkSync(file)}, which is gone`);
        continue;
      }
      if (!fs.statSync(file).isFile() || fs.statSync(file).size > 64 * 1024) continue;
      for (const target of launcherTargets(fs.readFileSync(file, "utf8"))) if (!fs.existsSync(target)) problems.push(`${file} starts ${target}, which is gone`);
    }
  }
  return problems;
}

export function listeningPorts(table: string): Map<string, number> {
  const ports = new Map<string, number>();
  for (const line of table.split("\n").slice(1)) {
    const f = line.trim().split(/\s+/);
    if (f.length < 10 || f[3] !== "0A") continue;
    ports.set(f[9]!, parseInt(f[1]!.split(":").at(-1)!, 16));
  }
  return ports;
}

export function tcpListeners(pids: readonly number[]): string[] | null {
  if (!pids.length) return [];
  if (process.platform === "win32") return null;
  if (process.platform === "darwin") {
    const r = spawnSync("lsof", ["-nP", "-a", "-iTCP", "-sTCP:LISTEN", "-p", pids.join(","), "-Fpn"], { encoding: "utf8" });
    const found: string[] = [];
    let pid = "";
    for (const line of (r.stdout ?? "").split("\n")) {
      if (line.startsWith("p")) pid = line.slice(1);
      else if (line.startsWith("n")) found.push(`${pid} ${line.slice(1)}`);
    }
    return found;
  }
  const ports = new Map([...listeningPorts(readText("/proc/net/tcp")), ...listeningPorts(readText("/proc/net/tcp6"))]);
  const found: string[] = [];
  for (const pid of pids) {
    for (const fd of names(`/proc/${pid}/fd`)) {
      let target: string;
      try {
        target = fs.readlinkSync(`/proc/${pid}/fd/${fd}`);
      } catch {
        // The descriptor closed between the listing and the read.
        continue;
      }
      const inode = /^socket:\[(\d+)\]$/.exec(target)?.[1];
      if (inode && ports.has(inode)) found.push(`${pid} :${ports.get(inode)}`);
    }
  }
  return found;
}

export const OLD_VERSIONS = ["2026.11.1", "2026.11.2", "2026.11.3"];

/** A laptop that ran older apps: their kiwi versions on disk, ~/.kiwi/bin/kiwi linked to the newest. Each says its version and nothing else. */
export function seedOldVersions(kiwiHome: string, versions: readonly string[] = OLD_VERSIONS): void {
  for (const v of versions) {
    const exe = path.join(kiwiHome, "versions", v, "kiwi");
    fs.mkdirSync(path.dirname(exe), { recursive: true });
    fs.writeFileSync(exe, `#!/bin/sh\necho "kiwi ${v}"\n`, { mode: 0o755 });
  }
  fs.mkdirSync(path.join(kiwiHome, "bin"), { recursive: true });
  fs.symlinkSync(path.join(kiwiHome, "versions", versions.at(-1)!, "kiwi"), path.join(kiwiHome, "bin", "kiwi"));
}

export const versionFolders = (kiwiHome: string): string[] => names(path.join(kiwiHome, "versions")).sort();

export function pathLines(home: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const name of [".bashrc", ".bash_profile", ".profile", ".zshrc", ".zprofile", ".config/fish/config.fish"]) {
    const text = readText(path.join(home, name));
    const n = text.split("\n").filter((l) => l.includes(".kiwi/bin") && !l.trim().startsWith("#")).length;
    if (n) out[name] = n;
  }
  return out;
}

// Folders every platform keeps other apps' things in: an entry inside one is judged by its own name.
const SHARED_PARENTS = new Set([
  ".cache",
  ".config",
  ".config/fish",
  ".config/fish/conf.d",
  ".local",
  ".local/share",
  ".local/state",
  "Library",
  "Library/Application Support",
  "Library/Caches",
  "Library/HTTPStorages",
  "Library/Logs",
  "Library/Preferences",
  "Library/Saved Application State",
  "Library/WebKit",
  "AppData",
  "AppData/Local",
  "AppData/LocalLow",
  "AppData/Roaming",
  "AppData/Local/Programs",
  "Desktop",
  "Documents",
  "Downloads",
]);
// The shell profile the app puts ~/.kiwi/bin on PATH in (install.path_lines counts those lines), and what the system
// keeps for every app that draws text and pixels or checks certificates: the OpenGL shader and font caches and the NSS
// certificate store on Linux, the Direct3D shader cache and the Microsoft folders on Windows.
const EXPECTED = new Set([
  ".bashrc",
  ".bash_profile",
  ".profile",
  ".zshrc",
  ".zprofile",
  ".cache/mesa_shader_cache",
  ".cache/fontconfig",
  ".local/share/pki",
  "AppData/Local/D3DSCache",
  "AppData/Local/Microsoft",
  "AppData/Roaming/Microsoft",
]);

// The files Windows Explorer and the macOS Finder keep in any folder they show.
const FOLDER_SETTINGS = new Set(["desktop.ini", ".DS_Store"]);

/** What the run left in the home folder under a name that doesn't say Channels or kiwi, so a user can't tell where it came from. */
export function unnamedLeftovers(home: string, skip: readonly string[] = []): string[] {
  const found: string[] = [];
  const walk = (rel: string): void => {
    for (const name of names(path.join(home, rel))) {
      const entry = rel ? `${rel}/${name}` : name;
      const full = path.join(home, entry);
      if (skip.includes(full) || EXPECTED.has(entry) || FOLDER_SETTINGS.has(name) || /kiwi|channels/i.test(name)) continue;
      if (SHARED_PARENTS.has(entry) && fs.lstatSync(full).isDirectory()) walk(entry);
      else found.push(entry);
    }
  };
  walk("");
  return found.sort();
}

export function logTails(kiwiHome: string, lines = 30): string[] {
  const files = [path.join(kiwiHome, "daemon.log"), ...names(path.join(kiwiHome, "agents", "logs")).map((n) => path.join(kiwiHome, "agents", "logs", n))];
  return files.flatMap((file) => {
    const text = readText(file).trimEnd();
    if (!text) return [];
    return [`#### ${path.relative(path.dirname(kiwiHome), file).replaceAll("\\", "/")}`, "", "```", ...text.split(/\r?\n/).slice(-lines), "```", ""];
  });
}

interface SeatRow {
  agent: string;
  state: { link: string; unread: number; wakes: number; last_close: string | null };
}

export function seatLinks(listed: string): string[] {
  try {
    const rows = JSON.parse(listed) as SeatRow[];
    return rows.map(({ agent, state }) => `${agent}: link ${state.link}, ${state.unread} unread, ${state.wakes} wakes${state.last_close ? `, last closed: ${state.last_close}` : ""}`);
  } catch {
    // A failed run's report still shows what kiwi said, whatever its shape.
    return [listed.trim().slice(0, 300)];
  }
}

/** Git for Windows' bash, as Claude Code finds it to run commands; null elsewhere. */
function gitBash(): string | null {
  if (process.platform !== "win32") return null;
  const git = Bun.which("git");
  for (let dir = git ? path.dirname(git) : ""; dir && path.dirname(dir) !== dir; dir = path.dirname(dir)) {
    const bash = path.join(dir, "bin", "bash.exe");
    if (fs.existsSync(bash)) return bash;
  }
  return fs.existsSync("C:\\Program Files\\Git\\bin\\bash.exe") ? "C:\\Program Files\\Git\\bin\\bash.exe" : null;
}

function stubHarness(file: string, events: string, blobMb: number): void {
  fs.writeFileSync(
    file,
    `#!/usr/bin/env bun
import { appendFileSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
const note = (row) => appendFileSync(${JSON.stringify(events)}, JSON.stringify({ ...row, pid: process.pid, as: process.env.KIWI_AS ?? "" }) + "\\n");
// Claude Code runs its commands in a shell: Git Bash on Windows, which runs the agent's sh shim.
const BASH = ${JSON.stringify(gitBash())};
const viaShell = (words) => (BASH ? [BASH, "-c", words.map((w) => "'" + w + "'").join(" ")] : words);
const sid = process.argv.includes("--resume") ? process.argv[process.argv.indexOf("--resume") + 1] : "sess-" + process.pid + "-" + Date.now();
note({ ev: "spawn", sid, token: process.env.KIWI_SEAT_TOKEN, cwd: process.cwd() });
process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: sid, model: "claude-opus-4-6" }) + "\\n");
const decoder = new TextDecoder();
let buf = "";
let installed = false;
for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk, { stream: true });
  let idx = buf.indexOf("\\n");
  while (idx >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    idx = buf.indexOf("\\n");
    if (!line) continue;
    let content = line;
    try {
      content = JSON.parse(line)?.message?.content ?? line;
    } catch {}
    if (typeof content !== "string") content = JSON.stringify(content);
    note({ ev: "input", asks: content.includes("listen --now") });
    if (!installed && ${blobMb} > 0) {
      installed = true;
      const dir = "node_modules/.footprint";
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      writeFileSync(dir + "/blob", Buffer.alloc(${blobMb} * 1024 * 1024, 7));
    }
    if (content.includes("listen --now")) {
      const cmd = content.includes("--for-me") ? ["kiwi", "listen", "--now", "--for-me"] : ["kiwi", "listen", "--now"];
      const r = Bun.spawnSync(viaShell(cmd), { env: process.env, stdout: "pipe", stderr: "pipe" });
      const out = r.stdout.toString();
      const hit = /^#(\\d+)\\s.*step \\d+: run the tests/m.exec(out);
      if (!hit) note({ ev: "listened", code: r.exitCode, out: out.slice(0, 200), err: r.stderr.toString().slice(0, 300) });
      if (hit) {
        const sent = Bun.spawnSync(viaShell(["kiwi", "reply", hit[1], "done with #" + hit[1]]), { env: process.env, stdout: "pipe", stderr: "pipe" });
        note({ ev: "replied", code: sent.exitCode, err: sent.stderr.toString().slice(0, 300) });
      }
    }
    const told = /\\(#(\\d+)[^)]*\\): .*step \\d+: run the tests/.exec(content);
    const text = told ? "done with #" + told[1] : "ok";
    process.stdout.write(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: text }) + "\\n");
  }
}
note({ ev: "exit" });
`,
  );
  fs.chmodSync(file, 0o755);
}

interface Events {
  ev: string;
  pid: number;
  as: string;
  token?: string;
  code?: number;
  err?: string;
}

function readEvents(file: string): Events[] {
  return readText(file)
    .split("\n")
    .flatMap((l) => {
      try {
        return l.trim() ? [JSON.parse(l) as Events] : [];
      } catch {
        // A line being written right now.
        return [];
      }
    });
}

async function until<T>(fn: () => T | null | undefined | false | Promise<T | null | undefined | false>, label: string, ms = 60_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`footprint: timed out waiting for ${label}`);
    await Bun.sleep(250);
  }
}

export function proxiedHost(head: string): string | null {
  const line = head.split("\r\n", 1)[0] ?? "";
  const tunnel = /^CONNECT\s+(\[[^\]]+\]|[^\s:]+)(?::\d+)?\s/i.exec(line);
  if (tunnel) return tunnel[1]!.toLowerCase();
  const plain = /^[A-Z]+\s+[a-z][a-z0-9+.-]*:\/\/(\[[^\]]+\]|[^/\s:?#]+)/i.exec(line);
  return plain ? plain[1]!.toLowerCase() : null;
}

function refusingProxy(): { url: string; hosts: Set<string>; stop: () => void } {
  const hosts = new Set<string>();
  const server = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      data(socket, data) {
        const host = proxiedHost(new TextDecoder().decode(data));
        if (host) hosts.add(host);
        socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
      },
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, hosts, stop: () => server.stop(true) };
}

function git(cwd: string, ...args: string[]): void {
  const r = spawnSync("git", args, { cwd, env: { ...process.env, GIT_AUTHOR_NAME: "u", GIT_AUTHOR_EMAIL: "u@example.com", GIT_COMMITTER_NAME: "u", GIT_COMMITTER_EMAIL: "u@example.com" } });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}

export function cpuPct(before: ReadonlyMap<number, Proc>, after: readonly Proc[], elapsedMs: number, kind: Proc["kind"], role?: string): number {
  if (elapsedMs <= 0) return 0;
  let ticks = 0;
  for (const p of after) {
    if (p.kind !== kind || (role && p.role !== role)) continue;
    ticks += Math.max(0, p.ticks - (before.get(p.pid)?.ticks ?? p.ticks));
  }
  return Math.round(((ticks / TICK) * 1000 * 1000) / elapsedMs) / 10;
}

const mb = (bytes: number): number => Math.round((bytes / MB) * 10) / 10;

function table(procs: Proc[]): string {
  return procs.map((p) => `${String(p.pid).padStart(7)} ${String(Math.round(p.rssKb / 1024)).padStart(5)} MB  ${p.kind.padEnd(7)} ${p.role.padEnd(16)} ${p.argv.join(" ").slice(0, 140)}`).join("\n");
}

export interface LeftFile {
  path: string;
  bytes: number;
  written: string;
}

export interface Unread {
  path: string;
  why: string;
}

export interface AfterUninstall {
  bytes: number;
  folders: { path: string; bytes: number }[];
  files: LeftFile[];
  notOurs: LeftFile[];
  unread: Unread[];
}

function seen<T>(at: string, look: () => T, unread: Unread[]): T | null {
  try {
    return look();
  } catch (err) {
    // Gone since its folder was listed: not left behind. Anything else goes in the report.
    const why = codeOf(err);
    if (why !== "ENOENT") unread.push({ path: at, why });
    return null;
  }
}

function filesUnder(at: string, unread: Unread[]): LeftFile[] {
  const st = seen(at, () => fs.lstatSync(at), unread);
  if (!st) return [];
  if (!st.isDirectory()) return [{ path: at, bytes: st.blocks * 512, written: st.mtime.toISOString() }];
  return (seen(at, () => fs.readdirSync(at), unread) ?? []).flatMap((name) => filesUnder(path.join(at, name), unread));
}

const total = (rows: readonly { bytes: number }[]): number => rows.reduce((sum, r) => sum + r.bytes, 0);
const biggestFirst = (a: { bytes: number }, b: { bytes: number }): number => b.bytes - a.bytes;

const POWERSHELL_CACHE = path.join("AppData", "Local", "Microsoft", "Windows", "PowerShell", "ModuleAnalysisCache");

export function leftAfterUninstall(home: string, platform: NodeJS.Platform = process.platform): AfterUninstall {
  const unread: Unread[] = [];
  const notOurs: LeftFile[] = [];
  const named = (at: string): string => (platform === "win32" ? at.toLowerCase() : at);
  const counts = (f: LeftFile): boolean => named(path.relative(home, f.path)) !== named(POWERSHELL_CACHE);
  const folders: AfterUninstall["folders"] = [];
  const files: LeftFile[] = [];
  for (const side of ["Local", "Roaming"]) {
    const dir = path.join(home, "AppData", side);
    for (const name of seen(dir, () => fs.readdirSync(dir), unread) ?? []) {
      if (name === "Temp" || name.startsWith("com.kiwiinit.")) continue;
      const full = path.join(dir, name);
      const all = filesUnder(full, unread);
      const found = all.filter(counts);
      notOurs.push(...all.filter((f) => !counts(f)));
      folders.push({ path: full, bytes: total(found) });
      files.push(...found);
    }
  }
  return { bytes: total(files), folders: folders.filter((f) => f.bytes > 0).sort(biggestFirst), files: files.sort(biggestFirst), notOurs, unread };
}

const codeOf = (err: unknown): string => (err instanceof Error && "code" in err ? String(err.code) : String(err));

function unlessGone<T>(look: () => T, gone: T): T {
  try {
    return look();
  } catch (err) {
    // Not there is an answer; anything else is for the caller to report.
    if (codeOf(err) === "ENOENT") return gone;
    throw err;
  }
}

export function shortcutsLeft(home: string): string[] {
  const folders = [path.join(home, "Desktop"), path.join(home, "AppData", "Roaming", "Microsoft", "Windows", "Start Menu", "Programs")];
  return folders.flatMap((dir) =>
    unlessGone(() => fs.readdirSync(dir), [])
      .filter((name) => /^channels.*\.lnk$/i.test(name))
      .map((name) => path.join(dir, name)),
  );
}

export interface Uninstalled {
  failed: string | null;
  shortcuts: string[] | null;
}

export function startUninstaller(uninstaller: string, env: NodeJS.ProcessEnv, within: number): string | null {
  const r = spawnSync(uninstaller, ["/S"], { env, timeout: within });
  if (r.error) return `it couldn't be run (${codeOf(r.error)})`;
  return r.status === 0 ? null : `it exited ${r.status ?? r.signal}`;
}

export async function uninstall(home: string, uninstaller: string, start: (within: number) => string | null, within = 60_000, every = 1_000): Promise<Uninstalled> {
  const until = Date.now() + within;
  const look = (): Uninstalled => {
    try {
      const there = unlessGone(() => !!fs.lstatSync(uninstaller), false);
      return { failed: there ? `${uninstaller} was still there after ${within / 1000} s` : null, shortcuts: shortcutsLeft(home) };
    } catch (err) {
      // A file on its way out can refuse a look: only the last look counts, and it is reported.
      return { failed: `couldn't look for what is left (${codeOf(err)})`, shortcuts: null };
    }
  };
  if (!fs.existsSync(uninstaller)) return { ...look(), failed: `there is no ${uninstaller}` };
  const rest = (): number => until - Date.now();
  const wrong = rest() > 0 ? start(rest()) : "there was no time left to start it";
  let last = look();
  while (!wrong && (last.failed || last.shortcuts?.length) && rest() > 0) {
    await Bun.sleep(Math.min(every, rest()));
    last = look();
  }
  return { ...last, failed: wrong ?? last.failed };
}

export function uninstallNotes(home: string, left: AfterUninstall, most = 10): string[] {
  const kb = (bytes: number): number => Math.round(bytes / 1024);
  const at = (p: string): string => `\`${p.replace(home, "~")}\``;
  const rest = left.files.slice(most);
  return [
    ...left.folders.map((f) => `Uninstalling left ${mb(f.bytes)} MB in ${at(f.path)}.`),
    ...left.files.slice(0, most).map((f) => `Left after the uninstall: ${kb(f.bytes)} KB in ${at(f.path)}, written ${f.written}.`),
    ...(rest.length ? [`Left after the uninstall: ${kb(total(rest))} KB in ${rest.length} smaller files, all named in footprint.json.`] : []),
    ...left.notOurs.map((f) => `Left after the uninstall but not counted, because Windows PowerShell keeps it for itself: ${kb(f.bytes)} KB in ${at(f.path)}, written ${f.written}.`),
    ...left.unread.map((u) => `Left after the uninstall but not counted, because it couldn't be read (${u.why}): ${at(u.path)}.`),
  ];
}

export function report(findings: Finding[], notes: string[], extra: string): string {
  const over = findings.filter((f) => f.over);
  const off = findings.filter((f) => !f.over && f.offTarget);
  const line = (f: Finding): string =>
    `| ${f.over ? "❌ over budget" : f.offTarget ? "⚠️ off target" : "✅"} | \`${f.metric}\` | ${f.value} ${f.budget.unit} | ${f.budget.min !== undefined ? `≥ ${f.budget.min}` : f.budget.max} | ${f.budget.target ?? "–"} | ${f.budget.what}${f.budget.owner ? ` (fix: ${f.budget.owner})` : ""} |`;
  return [
    `## Footprint: what a real user's computer carries`,
    "",
    over.length ? `**${over.length} budget${over.length > 1 ? "s" : ""} broken.** This change makes Channels heavier than v2 allows.` : "No budget broken.",
    off.length ? `${off.length} measure${off.length > 1 ? "s are" : " is"} within budget but still above the target the user wants.` : "",
    "",
    "| | measure | now | budget | target | what it is |",
    "|---|---|---|---|---|---|",
    ...[...over, ...off, ...findings.filter((f) => !f.over && !f.offTarget)].map(line),
    "",
    ...(notes.length ? ["### Things a user would notice", "", ...notes.map((n) => `- ${n}`), ""] : []),
    extra,
  ].join("\n");
}

const USAGE = `What Channels costs a user's computer: installs the app (or kiwi alone) in a fresh home, runs a channel of agents through spawn, work and end, quits, and checks scripts/footprint-budgets.json.

  bun scripts/footprint.ts --app Channels.AppImage | --cli dist/kiwi [--agents 4] [--minutes 3] [--blob 40] [--budgets file] [--out dir] [--keep]

  --app      the packaged app to install (an AppImage, Channels.app on a Mac, Channels-Setup.exe on Windows)
  --cli      a kiwi binary instead of the app
  --agents   agents in the channel, the coordinator included (at least 2)
  --minutes  how long the agents work
  --blob     MB each worker writes into its node_modules
  --budgets  the budgets file to judge against
  --out      a folder for footprint.md and footprint.json
  --keep     keep the temp home afterwards, to look inside it`;

async function main(): Promise<void> {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    console.log(USAGE);
    process.exit(0);
  }
  const { values } = parseArgs({
    options: {
      app: { type: "string" },
      cli: { type: "string" },
      agents: { type: "string", default: "4" },
      minutes: { type: "string", default: "3" },
      blob: { type: "string", default: "40" },
      budgets: { type: "string", default: path.join(import.meta.dir, "footprint-budgets.json") },
      out: { type: "string", default: "" },
      keep: { type: "boolean", default: false },
    },
  });
  if (!values.app && !values.cli) {
    console.error(USAGE);
    process.exit(2);
  }
  const agents = Math.max(2, Number(values.agents));
  const workMs = Number(values.minutes) * 60_000;
  const budgets = JSON.parse(fs.readFileSync(values.budgets, "utf8")) as Budgets;
  const tmpBefore = new Set(names(os.tmpdir()));
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "kiwi-footprint-")));
  const home = path.join(root, "home");
  const project = path.join(home, "code", "project");
  const stubDir = path.join(root, "harness-bin");
  const events = path.join(root, "harness-events.jsonl");
  const claudeDir = path.join(root, "claude");
  for (const d of [home, project, stubDir, claudeDir]) fs.mkdirSync(d, { recursive: true });
  // Windows runs the stub as a compiled claude.exe. Its source needs a .ts name: bun build took an
  // extensionless "claude" for a file to embed, and the exe it made ran nothing and exited 0.
  const stubSource = process.platform === "win32" ? path.join(root, "claude-stub.ts") : path.join(stubDir, "claude");
  stubHarness(stubSource, events, Number(values.blob));
  if (process.platform === "win32") {
    const built = spawnSync(process.execPath, ["build", "--compile", stubSource, "--outfile", path.join(stubDir, "claude.exe")], { encoding: "utf8" });
    if (built.status !== 0) throw new Error(`footprint: the stub harness didn't compile: ${built.stderr}`);
  }
  fs.writeFileSync(path.join(project, ".gitignore"), "node_modules/\n");
  fs.writeFileSync(path.join(project, "README.md"), "# project\n");
  git(project, "init", "-q", "-b", "main");
  git(project, "add", ".");
  git(project, "commit", "-q", "-m", "init");

  const relay = startRelay({ port: 0, hostname: "127.0.0.1", dataDir: path.join(root, "relay"), devNoRateLimits: true });
  const relayUrl = relay.url.origin;
  const kiwiHome = path.join(home, ".kiwi");
  const kiwiBin = path.join(kiwiHome, "bin", process.platform === "win32" ? "kiwi.exe" : "kiwi");
  const session = process.platform === "linux" ? await ownSession(path.join(root, "session")) : null;
  const userEnv: Record<string, string> = {
    HOME: home,
    USERPROFILE: home,
    ...(process.platform === "win32"
      ? {
          SystemRoot: process.env["SystemRoot"] ?? "C:\\Windows",
          // Every Windows user has these: without PATHEXT, cmd.exe can't find kiwi.cmd by the name "kiwi".
          PATHEXT: process.env["PATHEXT"] ?? ".COM;.EXE;.BAT;.CMD",
          ComSpec: process.env["ComSpec"] ?? "C:\\Windows\\system32\\cmd.exe",
          TEMP: os.tmpdir(),
          TMP: os.tmpdir(),
          APPDATA: path.join(home, "AppData", "Roaming"),
          LOCALAPPDATA: path.join(home, "AppData", "Local"),
        }
      : {}),
    USER: os.userInfo().username,
    SHELL: "/bin/bash",
    LANG: "C.UTF-8",
    TMPDIR: os.tmpdir(),
    PATH: [stubDir, path.dirname(kiwiBin), process.env["PATH"] ?? "/usr/bin:/bin"].join(path.delimiter),
    CLAUDE_CONFIG_DIR: claudeDir,
    KIWI_NO_HOOKS: "1",
    KIWI_RELAY: relayUrl,
    KIWI_EL_RELAY: relayUrl,
    ...(session ? { DBUS_SESSION_BUS_ADDRESS: session.address } : {}),
  };
  const proxy = process.platform === "linux" ? refusingProxy() : null;
  const proxyEnv: Record<string, string> = proxy
    ? { http_proxy: proxy.url, https_proxy: proxy.url, HTTP_PROXY: proxy.url, HTTPS_PROXY: proxy.url, no_proxy: "127.0.0.1,localhost", NO_PROXY: "127.0.0.1,localhost" }
    : {};
  const measured: Record<string, number> = {};
  const notes: string[] = [];
  if (session?.without.length) notes.push(`The app ran without a keyring, so it kept its keys unencrypted: ${session.without.join(", ")} not installed.`);
  const sections: string[] = [];
  const skip = [project];
  if (process.platform === "darwin") {
    const keychains = path.join(home, "Library", "Keychains");
    fs.mkdirSync(keychains, { recursive: true });
    fs.mkdirSync(path.join(home, "Library", "Preferences"), { recursive: true });
    homeKeychain(home);
    skip.push(keychains, path.join(home, "Library", "Preferences", "com.apple.security.plist"));
  }
  let app: ChildProcess | null = null;
  let macBundle = "";
  let afterUninstall: AfterUninstall | null = null;
  const snap = (): Promise<Proc[]> => scan(home, stubDir, root);

  const kiwi = async (args: string[], env: Record<string, string> = {}, cwd = project): Promise<{ code: number; out: string; err: string }> => {
    const p = Bun.spawn([kiwiBin, ...args], { cwd, env: { ...userEnv, ...env }, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 120_000 });
    const [code, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
    return { code, out, err };
  };

  const cleanup = async (): Promise<void> => {
    if (process.platform === "win32" && values.app?.toLowerCase().endsWith(".exe")) {
      const uninstaller = path.join(home, "AppData", "Local", "Programs", "Channels", "Uninstall Channels.exe");
      const running = (await snap()).some((p) => p.kind === "app" && p.role !== "app crashpad-handler");
      const ended = running
        ? { failed: "not tried, the app was still running", shortcuts: null }
        : await uninstall(home, uninstaller, (within) => startUninstaller(uninstaller, { ...process.env, ...NO_HOME, ...userEnv }, within));
      measured["install.uninstall_failed"] = ended.failed ? 1 : 0;
      if (ended.failed) notes.push(`Windows: the uninstall failed: ${ended.failed.replace(home, "~")}.`);
      if (ended.shortcuts) measured["install.shortcuts_left"] = ended.shortcuts.length;
      notes.push(...(ended.shortcuts ?? []).map((f) => `Windows: a shortcut was left by the uninstall: \`${f.replace(home, "~")}\`.`));
      afterUninstall = leftAfterUninstall(home);
      measured["install.left_after_uninstall_mb"] = mb(afterUninstall.bytes);
      notes.push(...uninstallNotes(home, afterUninstall));
    }
    for (const p of await snap()) {
      try {
        process.kill(p.pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
    relay.stop(true);
    if (values.keep) return;
    try {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 1_000 });
    } catch (e) {
      // A file Windows still holds open stays in the temp folder; the measurements are already taken.
      console.error(`footprint: left ${root}: ${(e as Error).message}`);
    }
  };

  try {
    const upgrade = !!values.app && process.platform !== "win32";
    if (upgrade) seedOldVersions(kiwiHome);
    const t0 = Date.now();
    if (values.app) {
      const bundle = values.app.replace(/\/$/, "").endsWith(".app");
      const installer = values.app.toLowerCase().endsWith(".exe");
      const image = installer ? path.join(home, "AppData", "Local", "Programs", "Channels") : path.join(home, "Applications", bundle ? "Channels.app" : "Channels.AppImage");
      fs.mkdirSync(path.dirname(image), { recursive: true });
      if (installer) {
        const setup = spawnSync(values.app, ["/S", `/D=${image}`], { env: { ...process.env, ...NO_HOME, ...userEnv } });
        if (setup.status !== 0) throw new Error(`footprint: the installer exited ${setup.status}: ${setup.stderr}`);
      } else if (bundle) {
        const copied = spawnSync("ditto", [values.app, image]);
        if (copied.status !== 0) throw new Error(`footprint: ditto ${values.app}: ${copied.stderr}`);
        macBundle = image;
      } else {
        fs.copyFileSync(values.app, image);
        fs.chmodSync(image, 0o755);
      }
      measured["install.app_mb"] = mb(diskBytes(image));
      skip.push(installer ? image : path.dirname(image));
      const display = process.platform !== "linux" || process.env["DISPLAY"] ? [] : ["xvfb-run", "-a", "-s", "-screen 0 1280x800x24"];
      const start = installer ? path.join(image, "Channels.exe") : bundle ? path.join(image, "Contents", "MacOS", "Channels") : image;
      const cmd = [...display, start, ...(bundle || installer ? [] : ["--no-sandbox"])];
      const log = fs.openSync(path.join(root, "app.log"), "a");
      app = spawn(cmd[0]!, cmd.slice(1), {
        cwd: home,
        env: { ...userEnv, ...proxyEnv, APPIMAGE_EXTRACT_AND_RUN: "1", ...(bundle ? { CFFIXED_USER_HOME: home } : {}), ...(process.env["DISPLAY"] ? { DISPLAY: process.env["DISPLAY"] } : {}) },
        stdio: ["ignore", log, log],
        detached: process.platform !== "win32",
      });
      const placed = (): boolean => fs.existsSync(kiwiBin) && !(upgrade && OLD_VERSIONS.includes(path.basename(path.dirname(fs.realpathSync(kiwiBin)))));
      await until(async () => placed() && (await snap()).some((p) => p.role === "daemon"), "the app to place kiwi and start its daemon", 120_000).catch((e: unknown) => {
        const said = appLogErrors(home, [...skip, path.join(home, ".kiwi")]).slice(0, 5);
        throw new Error(`${e instanceof Error ? e.message : String(e)}; the app's main.log ${said.length ? `has:\n${said.join("\n")}` : "has no errors"}`);
      });
    } else {
      fs.mkdirSync(path.dirname(kiwiBin), { recursive: true });
      fs.copyFileSync(values.cli!, kiwiBin);
      fs.chmodSync(kiwiBin, 0o755);
    }
    measured["install.seconds"] = Math.round((Date.now() - t0) / 1000);
    await Bun.sleep(5_000);
    const said = await kiwi(["--version"]);
    const version = said.out.trim().split(/\s+/).pop() ?? "";
    measured["install.stale_cli"] = version === VERSION ? 0 : 1;
    if (version !== VERSION) notes.push(`\`kiwi --version\` on PATH says "${said.out.trim() || said.err.trim()}", not ${VERSION}: the user would be running an old or broken kiwi.`);

    let asLead: Record<string, string> | null = null;
    try {
      const owner = await setupChannel(relayUrl, { ownerName: "owner", personName: "owner" });
      const lead = PRESETS.find((p) => p.id === "lead")!;
      const invite = await owner.ownerCh.mintInvite({ handle: "clever-fox", nick: "Coordinator", persona: lead });
      const nonce = peekInvite(invite)!.nonce;
      const spawned = await kiwi([
        "spawn",
        "--code",
        owner.code,
        "--as",
        "clever-fox",
        "--folder",
        project,
        "--invite",
        invite,
        "--harness",
        "claude",
        "--nick",
        "Coordinator",
        "--relay",
        relayUrl,
        "--json",
      ]);
      if (spawned.code !== 0) {
        const log = readText(path.join(kiwiHome, "agents", "logs", "clever-fox.log"))
          .split("\n")
          .slice(-40)
          .join("\n");
        throw new Error(`footprint: kiwi spawn failed (${spawned.code}): ${spawned.err || spawned.out}\n${log}`);
      }
      await until(async () => {
        const reqs = await owner.ownerCh.requests({ person: owner.person.pk });
        const r = reqs.find((x) => x.invite?.kind === "live" && x.invite.invite.nonce === nonce);
        if (!r) return false;
        if (r.check === "unchecked") {
          await owner.ownerCh.checkRequest(r);
          return false;
        }
        if (r.check === "ready" && r.code) {
          await owner.ownerCh.approve(r, { persona: personaOf(lead) }, { person: owner.person.pk });
          return true;
        }
        return false;
      }, "the coordinator's admission");
      const leadToken = await until(() => readEvents(events).find((e) => e.as === "clever-fox" && e.ev === "spawn" && e.token)?.token, "the coordinator's harness");
      const alias = Object.keys((JSON.parse(readText(path.join(kiwiHome, "config.json")) || "{}") as { channels?: object }).channels ?? {})[0] ?? "";
      asLead = { KIWI_CHANNEL: alias, KIWI_AS: "clever-fox", KIWI_SEAT_TOKEN: leadToken };
      const leadPk = await until(async () => (await owner.ownerCh.members()).find((m) => m.name === "clever-fox")?.pk, "the coordinator in the member list");
      const workers: string[] = [];
      for (let i = 1; i < agents; i++) {
        const w = await kiwi(["spawn", "--role", "coder", "--json"], asLead);
        if (w.code !== 0) throw new Error(`footprint: the coordinator's kiwi spawn failed (${w.code}): ${w.err || w.out}`);
        workers.push((JSON.parse(w.out.trim().split("\n").at(-1) ?? "{}") as { handle: string }).handle);
      }
      await until(
        async () => {
          for (const r of await owner.ownerCh.requests({ person: owner.person.pk, inviters: [leadPk] })) {
            if (r.kind !== "agent" || r.invite?.kind !== "live" || r.invite.invite.by !== leadPk) continue;
            if (r.check === "unchecked") await owner.ownerCh.checkRequest(r);
            else if (r.check === "ready" && r.code) await owner.ownerCh.approve(r, undefined, { person: owner.person.pk });
          }
          return workers.every((h) => readEvents(events).some((e) => e.as === h && e.ev === "input"));
        },
        `${workers.length} workers admitted and briefed`,
        120_000,
      );

      const ports: string[] = [];
      let peak: Proc[] = [];
      let peakRss = 0;
      const roleRss: Record<string, number> = {};
      const sample = async (): Promise<void> => {
        const procs = await snap();
        const kiwis = procs.filter((p) => p.kind === "kiwi" && p.ageS >= 10);
        const rss = kiwis.reduce((s, p) => s + p.rssKb, 0);
        if (kiwis.length > peak.filter((p) => p.kind === "kiwi").length || rss > peakRss) peak = procs;
        peakRss = Math.max(peakRss, rss);
        measured["procs.kiwi_peak"] = Math.max(measured["procs.kiwi_peak"] ?? 0, kiwis.length);
        measured["procs.daemons_peak"] = Math.max(measured["procs.daemons_peak"] ?? 0, kiwis.filter((p) => p.role === "daemon").length);
        const listening = tcpListeners(procs.filter((p) => p.kind === "app" || p.kind === "kiwi").map((p) => p.pid));
        if (listening) {
          measured["net.tcp_listeners"] = Math.max(measured["net.tcp_listeners"] ?? 0, listening.length);
          for (const l of listening) if (!ports.includes(l)) ports.push(l);
        }
        measured["procs.deleted_exe"] = Math.max(measured["procs.deleted_exe"] ?? 0, procs.filter((p) => p.kind !== "other" && p.exe.endsWith(" (deleted)")).length);
        for (const p of procs) roleRss[p.kind === "app" ? "app" : p.role] = Math.max(roleRss[p.kind === "app" ? "app" : p.role] ?? 0, p.rssKb);
        measured["rss.app_total_mb"] = Math.max(measured["rss.app_total_mb"] ?? 0, Math.round(procs.filter((p) => p.kind === "app").reduce((s, p) => s + p.rssKb, 0) / 1024));
      };
      const sampler = setInterval(() => void sample(), 2_000);
      measured["disk.kiwi_state_peak_mb"] = 0;
      const diskSampler = setInterval(() => {
        measured["disk.kiwi_state_peak_mb"] = Math.max(measured["disk.kiwi_state_peak_mb"]!, mb(stateBytes(kiwiHome)));
      }, 15_000);
      const everyone = ["clever-fox", ...workers];
      const workBefore = new Map((await snap()).map((p) => [p.pid, p]));
      const workStart = Date.now();
      const workEnd = workStart + workMs;
      let sent = 0;
      while (Date.now() < workEnd) {
        const who = everyone[sent % everyone.length]!;
        await owner.ownerCh.send(`@${who} step ${sent}: run the tests`, { kind: "msg", to: [who] });
        sent++;
        await Bun.sleep(Math.min(10_000, Math.max(2_000, workEnd - Date.now())));
      }
      const workAfter = await snap();
      const workElapsedMs = Date.now() - workStart;
      measured["cpu.working_daemon_pct"] = cpuPct(workBefore, workAfter, workElapsedMs, "kiwi", "daemon");
      if (app) measured["cpu.working_app_pct"] = cpuPct(workBefore, workAfter, workElapsedMs, "app");
      clearInterval(sampler);
      if (ports.length) notes.push(`The app or kiwi listened on TCP: ${ports.join(", ")}. Anything on this computer, or the network, can knock.`);
      clearInterval(diskSampler);
      await sample();
      const said = (await owner.ownerCh.history(0)).messages.flatMap((m) => (everyone.includes(m.from) ? [/^done with #(\d+)$/.exec(m.body)?.[1]] : []));
      const replied = new Set(said.filter((n) => n !== undefined)).size;
      measured["work.replies_missing_pct"] = sent ? Math.round(((sent - Math.min(sent, replied)) / sent) * 100) : 0;
      if (replied < sent) {
        sections.push("### What the stub harness noted (replies went missing)", "", "```", ...readText(events).trimEnd().split(/\r?\n/).slice(-20), "```", "");
        const tails = logTails(kiwiHome, 60);
        if (tails.length) sections.push("### What kiwi logged while replies went missing", "", ...tails);
        const seats = await kiwi(["agent", "--json"]);
        sections.push("### Each agent's relay link while replies went missing", "", "```", ...(seats.code === 0 ? seatLinks(seats.out) : [(seats.err || seats.out).trim().slice(0, 300)]), "```", "");
        // Where a Mac's daemon spends its time when it stops answering: macOS's sampler.
        const daemon = (await snap()).find((p) => p.role === "daemon");
        if (daemon && process.platform === "darwin") {
          const sampled = Bun.spawnSync(["sample", String(daemon.pid), "2"], { stdout: "pipe", stderr: "pipe" }).stdout.toString();
          const calls = sampled.slice(sampled.indexOf("Call graph:")).split(/\r?\n/).slice(0, 120);
          sections.push("### Where the daemon spent its time (sample)", "", "```", ...calls, "```", "");
        }
      }
      measured["procs.kiwi_per_agent"] = Math.round(((measured["procs.kiwi_peak"]! - measured["procs.daemons_peak"]!) / agents) * 100) / 100;
      measured["rss.kiwi_total_mb"] = Math.round(peakRss / 1024);
      measured["rss.daemon_mb"] = Math.round((roleRss["daemon"] ?? 0) / 1024);
      measured["rss.runner_mb"] = Math.round((roleRss["runner"] ?? 0) / 1024);
      sections.push("### Processes at the busiest moment", "", "```", "    pid   rss       kind    role", table(peak), "```", "");

      await Bun.sleep(20_000);
      const before = new Map((await snap()).map((p) => [p.pid, p]));
      const idleMs = 30_000;
      await Bun.sleep(idleMs);
      const after = await snap();
      measured["cpu.idle_kiwi_pct"] = cpuPct(before, after, idleMs, "kiwi");
      measured["cpu.idle_daemon_pct"] = cpuPct(before, after, idleMs, "kiwi", "daemon");
      if (app) measured["cpu.idle_app_pct"] = cpuPct(before, after, idleMs, "app");

      for (const h of workers) {
        const ended = await kiwi(["end", h, "footprint run: the work is done"], asLead);
        if (ended.code !== 0) notes.push(`\`kiwi end ${h}\` failed: ${(ended.err || ended.out).trim().slice(0, 300)}`);
        else if (!/^ended @/.test(ended.out) || ended.out.includes("stays")) notes.push(`\`kiwi end ${h}\` said: ${ended.out.trim().slice(0, 300)}`);
      }
      await until(
        async () => {
          const procs = await snap();
          return workers.every((h) => !procs.some((p) => p.role === "runner" && p.argv.join(" ").includes(h)));
        },
        "ended workers' runners to stop",
        90_000,
      ).catch((e: Error) => notes.push(e.message));
      await Bun.sleep(5_000);
      const afterEnd = await snap();
      measured["procs.kiwi_after_end"] = afterEnd.filter((p) => p.kind === "kiwi").length;
      measured["rss.app_after_end_mb"] = Math.round(afterEnd.filter((p) => p.kind === "app").reduce((s, p) => s + p.rssKb, 0) / 1024);
      measured["procs.harness_after_end"] = afterEnd.filter((p) => p.kind === "harness").length;
      const agentDirs = path.join(kiwiHome, "agents");
      const leftWorktrees = workers.filter((h) => biggest(agentDirs, 3).some((r) => path.basename(r.path) === h));
      measured["disk.worktrees_left"] = leftWorktrees.length;
      if (leftWorktrees.length) notes.push(`Ended agents left their worktrees on disk: ${leftWorktrees.join(", ")}.`);
      const leftovers = endedAgentFiles(kiwiHome, workers);
      measured["disk.ended_agent_files"] = leftovers.length;
      if (leftovers.length) notes.push(`Ended agents left ${leftovers.length} files in ~/.kiwi: ${leftovers.map((f) => `\`${f.replace(home, "~")}\``).join(", ")}.`);
      measured["disk.kiwi_state_mb"] = mb(stateBytes(kiwiHome));
      measured["disk.home_mb"] = mb(diskBytes(home, [...skip, path.join(home, "Applications")]));
      const copies = kiwiBinaries(home, skip);
      measured["install.kiwi_copies"] = copies.length;
      measured["install.kiwi_copies_mb"] = mb(copies.reduce((s, f) => s + fs.statSync(f).size, 0));
      const logs = logFiles(home, [...skip, path.join(home, "Applications")]);
      measured["disk.logs_kb"] = Math.round(logs.reduce((s, l) => s + l.bytes, 0) / 1024);
      const loudest = logs[0];
      if (loudest) notes.push(`Logs: ${logs.length} files, ${measured["disk.logs_kb"]} KB; the biggest is \`${loudest.path.replace(home, "~")}\` (${Math.round(loudest.bytes / 1024)} KB).`);
      if (copies.length > 1)
        notes.push(`${copies.length} copies of the kiwi binary on disk (${measured["install.kiwi_copies_mb"]} MB): ${copies.map((c) => `\`${c.replace(home, "~")}\``).join(", ")}.`);
      const broken = brokenLaunchers([path.join(kiwiHome, "bin"), path.join(kiwiHome, "agents", "bin")]);
      measured["install.broken_launchers"] = broken.length;
      const versions = versionFolders(kiwiHome);
      measured["install.kiwi_versions"] = versions.length;
      if (versions.length > (upgrade ? 2 : 1)) notes.push(`~/.kiwi/versions keeps ${versions.join(", ")}${upgrade ? ` after an update from ${OLD_VERSIONS.join(", ")}` : ""}.`);
      for (const b of broken) notes.push(`Dangling launcher: ${b.replaceAll(home, "~")}.`);
      const daemonErrors = daemonLogErrors(kiwiHome);
      measured["kiwi.daemon_log_errors"] = daemonErrors.length;
      for (const e of daemonErrors.slice(0, 5)) notes.push(`daemon.log has an error: \`${e.slice(0, 300).replaceAll(home, "~")}\``);
      const lines = pathLines(home);
      if (process.platform !== "win32") measured["install.path_lines"] = Math.max(0, ...Object.values(lines));
      if ((measured["install.path_lines"] ?? 0) > 1) notes.push(`The shell profile adds ~/.kiwi/bin to PATH more than once: ${JSON.stringify(lines)}.`);
      sections.push(
        "### Biggest things on disk after the agents ended",
        "",
        "```",
        ...biggest(home, 4, [...skip, path.join(home, "Applications")])
          .slice(0, 15)
          .map((r) => `${String(mb(r.bytes)).padStart(8)} MB  ${r.path.replace(home, "~")}`),
        "```",
        "",
        "### Processes after the workers ended (the coordinator stays)",
        "",
        "```",
        table(afterEnd),
        "```",
        "",
      );
      measured["work.agents_failed"] = 0;
    } catch (e) {
      measured["work.agents_failed"] = 1;
      notes.push(`The agents never ran, so nothing past the install was measured: ${(e as Error).message.slice(0, 1500)}`);
      const tails = logTails(kiwiHome);
      if (tails.length) sections.push("### What kiwi logged before the agents failed", "", ...tails);
      const heard = readText(events).trimEnd();
      sections.push("### What the stub harness noted", "", "```", ...(heard ? heard.split(/\r?\n/).slice(-20) : ["(nothing: no stub harness ever started)"]), "```", "");
    }

    if (asLead) await kiwi(["run", "--stop"], asLead);
    if (app?.pid) {
      const mains = (await snap()).filter((x) => x.kind === "app" && x.role === "app main" && !x.exe.endsWith(".AppImage"));
      // Quit the way a user would where the platform lets us: Cmd+Q on a Mac is an Apple Event quit. A group SIGTERM
      // kills the helpers before the app can stop them, and on macOS that sometimes leaves the app respawning them.
      const asked = macBundle ? spawnSync("osascript", ["-e", `tell application ${JSON.stringify(macBundle)} to quit`], { timeout: 20_000 }) : null;
      if (asked)
        notes.push(
          asked.status === 0 ? "Mac: quit the app with an Apple Event, as Cmd+Q does." : `Mac: the Apple Event quit failed (${String(asked.stderr).trim().slice(0, 200)}), so the app got a SIGTERM.`,
        );
      if (process.platform === "win32") for (const p of mains) spawnSync("taskkill", ["/PID", String(p.pid)]);
      else if (asked) {
        if (asked.status !== 0)
          for (const p of mains) {
            try {
              process.kill(p.pid, "SIGTERM");
            } catch {
              // It already quit.
            }
          }
      } else
        for (const p of mains) {
          try {
            process.kill(p.pid, "SIGTERM");
          } catch {
            // It already quit.
          }
        }
    }
    // A quit can take a few seconds (macOS runners are slow to tear Electron down), so wait for the app to be gone
    // rather than for a fixed time, and say how long it took.
    const quitAt = Date.now();
    let forced = false;
    let left = await snap();
    while (Date.now() - quitAt < 30_000 && left.some((p) => p.kind === "app" && p.role !== "app crashpad-handler")) {
      await Bun.sleep(1_000);
      left = await snap();
      // On Windows a close only sends the app to the tray, and a user quits from the tray menu, which this run can't
      // click. So after 10 s end the main process the hard way and count what outlives it.
      if (process.platform === "win32" && Date.now() - quitAt > 10_000 && !forced) {
        forced = true;
        for (const p of left.filter((x) => x.kind === "app" && x.role === "app main")) spawnSync("taskkill", ["/F", "/PID", String(p.pid)]);
        notes.push("Windows: the app went to the tray on close, so its main process was ended with taskkill /F after 10 s.");
      }
      if (process.platform === "linux" && app?.pid && Date.now() - quitAt > 10_000 && !forced) {
        forced = true;
        try {
          process.kill(-app.pid, "SIGTERM");
        } catch {
          // The app's process group is already gone.
        }
        notes.push("Linux: the app was still running 10 s after its main process got a SIGTERM, so its whole process group got one.");
      }
    }
    if (app?.pid)
      notes.push(
        `The app took ${((Date.now() - quitAt) / 1000).toFixed(0)} s to quit${left.some((p) => p.kind === "app" && p.role !== "app crashpad-handler") ? " and was still running after 30 s" : ""}.`,
      );
    await Bun.sleep(5_000);
    left = await snap();
    if (app?.pid) {
      measured["disk.app_data_mb"] = mb(appDataBytes(home));
      notes.push(
        `The app's data folder takes ${measured["disk.app_data_mb"]} MB: ${
          appDataDirs(home)
            .map((d) => `\`${d.replace(home, "~")}\``)
            .join(", ") || "none found"
        }.`,
      );
    }
    // Chromium's crash reporter sometimes outlives the app on macOS for a while: count it on its own so a stray app or
    // kiwi process still fails the run.
    const crashpad = (p: Proc): boolean => p.role === "app crashpad-handler";
    if (app && process.platform === "linux") {
      const strays = names(os.tmpdir())
        .filter((n) => !tmpBefore.has(n) && path.join(os.tmpdir(), n) !== root)
        .map((n) => ({ name: n, bytes: diskBytes(path.join(os.tmpdir(), n)) }));
      measured["disk.tmp_left_mb"] = mb(strays.reduce((sum, x) => sum + x.bytes, 0));
      if (strays.length) notes.push(`Left in the temp folder after the app quit: ${strays.map((x) => `\`${x.name}\` (${mb(x.bytes)} MB)`).join(", ")}.`);
    }
    measured["procs.left_after_quit"] = left.filter((p) => p.kind !== "harness" && p.role !== "daemon" && !crashpad(p)).length;
    measured["procs.crashpad_after_quit"] = left.filter(crashpad).length;
    measured["procs.daemon_after_quit"] = left.filter((p) => p.role === "daemon").length;
    if (app) {
      const all = appLogErrors(home, [...skip, path.join(home, ".kiwi"), path.join(home, "Applications")]);
      const unsignedTestBuild = all.filter((e) => /isn't signed like this app/.test(e));
      const logged = all.filter((e) => !unsignedTestBuild.includes(e));
      measured["app.log_errors"] = logged.length;
      if (unsignedTestBuild.length) notes.push(`Not counted: this unsigned test build refused a signed release from the update feed (${unsignedTestBuild.length}×), which a released app doesn't.`);
      for (const e of logged.slice(0, 5)) notes.push(`The app logged an error: \`${e.slice(0, 300)}\``);
    }
    const unnamed = unnamedLeftovers(home, [...skip, path.join(home, "code"), path.join(home, "Applications")]);
    measured["disk.unnamed_leftovers"] = unnamed.length;
    if (unnamed.length) notes.push(`Left in the home folder under a name that doesn't say Channels or kiwi: ${unnamed.map((u) => `\`~/${u}\``).join(", ")}.`);
    if (left.length) sections.push("### Still running after the app quit and every agent stopped", "", "```", table(left), "```", "");
    if (proxy && app) {
      measured["net.outside_hosts"] = proxy.hosts.size;
      if (proxy.hosts.size)
        notes.push(
          `The app or kiwi tried to reach ${[...proxy.hosts]
            .sort()
            .map((h) => `\`${h}\``)
            .join(", ")} (refused here), besides the relay.`,
        );
    }
  } finally {
    proxy?.stop();
    await cleanup();
    session?.stop();
  }

  const findings = judge(measured, budgets);
  const text = report(findings, notes, sections.join("\n"));
  console.log(text);
  if (values.out) {
    fs.mkdirSync(values.out, { recursive: true });
    fs.writeFileSync(path.join(values.out, "footprint.md"), text);
    fs.writeFileSync(path.join(values.out, "footprint.json"), JSON.stringify({ version: VERSION, measured, findings, notes, afterUninstall }, null, 2));
  }
  if (process.env["GITHUB_STEP_SUMMARY"]) fs.appendFileSync(process.env["GITHUB_STEP_SUMMARY"], text + "\n");
  process.exit(findings.some((f) => f.over) ? 1 : 0);
}

if (import.meta.main) await main();
