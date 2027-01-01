import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { NO_HOME } from "../test/kiwi-home.ts";
import { describeWindow, waitForShownWindow } from "./shown-window.ts";

const { values } = parseArgs({ options: { setup: { type: "string" }, "without-powershell": { type: "boolean", default: false } } });
if (process.platform !== "win32" || !values.setup || !process.env.CI) {
  console.error("usage, on a Windows CI machine only: bun scripts/installer-check.ts --setup Channels-Setup.exe [--without-powershell]");
  process.exit(2);
}
const setup = path.resolve(values.setup);
const BLOCK = "HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Image File Execution Options\\powershell.exe";

const home = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "installer-"));
const installed = path.join(home, "Programs", "Channels");
const env = { ...process.env, ...NO_HOME, USERPROFILE: home, HOME: home, APPDATA: path.join(home, "Roaming"), LOCALAPPDATA: path.join(home, "Local") };
for (const dir of [env.APPDATA, env.LOCALAPPDATA]) fs.mkdirSync(dir, { recursive: true });

const running = (p: ChildProcess) => p.exitCode === null && p.signalCode === null;
const failures: string[] = [];
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures.push(what);
};

function startIn(folder: string): ChildProcess {
  fs.mkdirSync(folder, { recursive: true });
  const exe = path.join(folder, "channels.exe");
  fs.copyFileSync(process.execPath, exe);
  return spawn(exe, ["-e", "setInterval(() => {}, 1000)"], { env, stdio: "ignore" });
}

async function startApp(): Promise<ChildProcess> {
  const app = spawn(path.join(installed, "Channels.exe"), [], { env, stdio: "ignore" });
  const showsWindow = async (what: string, ms: number): Promise<void> => {
    const { shown, windows } = await waitForShownWindow(app.pid ?? 0, "Channels", ms);
    check(shown !== null, `${what} (${windows.map(describeWindow).join("; ") || "it has none"})`);
  };
  await showsWindow("the app shows its window", 45_000);
  await Bun.sleep(8_000);
  await showsWindow("the app still shows its window", 0);
  check(running(app), "the app runs");
  return app;
}

async function timed(what: string, exe: string, args: string[]): Promise<void> {
  const at = performance.now();
  const r = spawnSync(exe, args, { env, timeout: 180_000 });
  check(r.status === 0, `${what} ended with 0 (${r.status ?? r.error?.message ?? r.signal}) after ${((performance.now() - at) / 1000).toFixed(1)} s`);
  await Bun.sleep(2_000);
}

async function gone(file: string): Promise<boolean> {
  for (let i = 0; i < 120 && fs.existsSync(file); i++) await Bun.sleep(500);
  return !fs.existsSync(file);
}

const others: [string, ChildProcess][] = [];
let inside: ChildProcess | undefined;
if (values["without-powershell"]) spawnSync("reg", ["add", BLOCK, "/v", "Debugger", "/d", "C:\\blocked-by-policy.exe", "/f"], { stdio: "inherit" });
try {
  const tried = spawnSync("powershell.exe", ["-NoProfile", "-C", "exit 0"]);
  check((tried.status === 0) !== values["without-powershell"], `PowerShell ${tried.status === 0 ? "runs" : "is blocked"}`);
  others.push(["another folder", startIn(path.join(home, "bin"))], ["a folder whose name starts the same", startIn(`${installed}-other`)]);
  inside = startIn(installed);
  await Bun.sleep(1_000);
  check(running(inside), "channels.exe from the install folder runs");
  for (const [where, p] of others) check(running(p), `channels.exe from ${where} runs`);
  await timed("the first install", setup, ["/S", `/D=${installed}`]);
  check(!running(inside), "the first install ended channels.exe from the install folder");
  for (const [where, p] of others) check(running(p), `channels.exe from ${where} still runs after the first install`);

  for (const folder of [installed, `${installed}\\`]) {
    const app = await startApp();
    await timed(`installing over the running app with /D=${folder}`, setup, ["/S", `/D=${folder}`]);
    check(!running(app), "the install ended the running app");
    for (const [where, p] of others) check(running(p), `channels.exe from ${where} still runs after the install`);
  }

  const last = await startApp();
  await timed("uninstalling the running app", path.join(installed, "Uninstall Channels.exe"), ["/S"]);
  check(await gone(path.join(installed, "Channels.exe")), "the uninstall removed the app");
  check(!running(last), "the uninstall ended the running app");
  for (const [where, p] of others) check(running(p), `channels.exe from ${where} still runs after the uninstall`);
} finally {
  if (values["without-powershell"]) spawnSync("reg", ["delete", BLOCK, "/v", "Debugger", "/f"], { stdio: "inherit" });
  inside?.kill();
  for (const [, p] of others) p.kill();
}
console.log(failures.length ? `${failures.length} failed` : "all as expected");
process.exit(failures.length ? 1 : 0);
