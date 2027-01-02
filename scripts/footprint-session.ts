import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const NO_SESSION = "unix:path=/nonexistent/kiwi-footprint-has-no-session-bus";

const NEEDED = ["dbus-daemon", "dbus-send", "gnome-keyring-daemon"];
const READY_MS = 10_000;

interface OwnSession {
  address: string;
  without: string[];
  stop: () => void;
}

async function until(what: string, started: ChildProcess[], look: () => boolean): Promise<void> {
  const end = Date.now() + READY_MS;
  while (!look()) {
    if (started.some((p) => p.exitCode !== null || p.signalCode !== null)) throw new Error(`footprint: a part of its own session ended before ${what}`);
    if (Date.now() > end) throw new Error(`footprint: its own session wasn't ready after ${READY_MS / 1000} s: ${what}`);
    await Bun.sleep(50);
  }
}

export async function ownSession(dir: string, searchPath: string = process.env["PATH"] ?? "/usr/bin:/bin"): Promise<OwnSession> {
  const without = NEEDED.filter((name) => !Bun.which(name, { PATH: searchPath }));
  if (without.length) return { address: NO_SESSION, without, stop: () => {} };
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const socket = path.join(dir, "bus");
  const address = `unix:path=${socket}`;
  const env = { PATH: searchPath, HOME: dir, XDG_RUNTIME_DIR: dir, LANG: "C.UTF-8", DBUS_SESSION_BUS_ADDRESS: address };
  const started: ChildProcess[] = [];
  const stop = (): void => started.forEach((p) => void p.kill());
  process.once("exit", stop);
  started.push(spawn("dbus-daemon", ["--session", "--nofork", "--nopidfile", `--address=${address}`], { env, stdio: "ignore" }));
  await until("its bus is there", started, () => fs.existsSync(socket));
  const keyring = spawn("gnome-keyring-daemon", ["--foreground", "--unlock", "--components=secrets"], { env, stdio: ["pipe", "ignore", "ignore"] });
  started.push(keyring);
  keyring.stdin.end("throwaway");
  const asks = ["--session", "--print-reply", "--dest=org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus.NameHasOwner", "string:org.freedesktop.secrets"];
  await until("its keyring answers", started, () => spawnSync("dbus-send", asks, { env, encoding: "utf8" }).stdout.includes("boolean true"));
  return { address, without, stop };
}
