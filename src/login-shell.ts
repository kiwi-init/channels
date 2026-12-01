import { execFileSync, spawn } from "node:child_process";
import { homedir } from "node:os";
import { basename, delimiter, isAbsolute, join } from "node:path";

const MARK = "__kiwi_login_path__";
const READ_MS = 5_000;

let reading: Promise<string | null> | null = null;

export function passwdShell(platform: NodeJS.Platform, entry: string): string | null {
  const shell = platform === "darwin" ? /^UserShell:\s*(\S+)/m.exec(entry)?.[1] : entry.trim().split(":")[6];
  return shell && isAbsolute(shell) ? shell : null;
}

function accountShell(env: Record<string, string | undefined>): string | null {
  const ask = (cmd: string, args: string[]): string => execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2_000 });
  try {
    const user = env.USER || env.LOGNAME || ask("/usr/bin/id", ["-un"]).trim();
    return passwdShell(process.platform, process.platform === "darwin" ? ask("/usr/bin/dscl", [".", "-read", `/Users/${user}`, "UserShell"]) : ask("/usr/bin/getent", ["passwd", user]));
  } catch {
    // No directory service, or no entry for this user: the platform's default shell then.
    return null;
  }
}

export function loginShell(env: Record<string, string | undefined> = process.env): string {
  const said = env.SHELL?.trim();
  if (said && isAbsolute(said)) return said;
  return accountShell(env) ?? (process.platform === "darwin" ? "/bin/zsh" : "/bin/sh");
}

export function pathAfterMark(out: string): string | null {
  const lines = out.split("\n").map((l) => l.replace(/\r$/, ""));
  const at = lines.lastIndexOf(MARK);
  if (at < 0 || at + 1 >= lines.length - 1) return null;
  return lines[at + 1]?.trim() || null;
}

export function readLoginPath(shell: string, env: Record<string, string | undefined> = process.env, ms = READ_MS): Promise<string | null> {
  return new Promise((resolve) => {
    let out = "";
    let done = false;
    const child = spawn(shell, ["-ilc", `echo ${MARK}; printenv PATH`], { env: { ...env, TERM: "dumb" }, stdio: ["ignore", "pipe", "ignore"], detached: true });
    const finish = (path: string | null): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.stdout?.destroy();
      child.unref();
      resolve(path);
    };
    const timer = setTimeout(() => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        // The shell and its group are already gone.
      }
      finish(null);
    }, ms);
    child.stdout?.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
      const path = pathAfterMark(out);
      if (path) finish(path);
    });
    child.on("error", () => finish(null));
    child.on("close", () => finish(pathAfterMark(out)));
  });
}

function fallbackPath(env: Record<string, string | undefined> = process.env): string {
  const user = env.HOME || homedir();
  return [env.PATH ?? "", join(user, ".local", "bin"), join(user, ".bun", "bin"), "/opt/homebrew/bin", "/usr/local/bin"].filter(Boolean).join(delimiter);
}

export async function loginPath(): Promise<string> {
  if (process.platform === "win32") return process.env.PATH ?? "";
  reading ??= readLoginPath(loginShell()).then((path) => {
    if (!path) reading = null;
    return path;
  });
  return (await reading) ?? fallbackPath();
}

const PROBE_MARK = "__kiwi_login_probe__";

const PROBE_END = "__kiwi_login_probe_end__";

export function probeLines(out: string): string[] | null {
  const lines = out.split("\n").map((l) => l.replace(ANSI, "").replace(/\r/g, "").trim());
  const at = lines.lastIndexOf(PROBE_MARK);
  const end = lines.lastIndexOf(PROBE_END);
  return at < 0 ? null : lines.slice(at + 1, end > at ? end : undefined).filter(Boolean);
}

function readAfterMark(argv: readonly string[], env: Record<string, string | undefined>, ms: number, cwd?: string, typed?: string): Promise<string[] | null> {
  return new Promise((resolve) => {
    let out = "";
    let done = false;
    const [cmd, ...rest] = argv;
    if (!cmd) return resolve(null);
    const child = spawn(cmd, rest, { env, stdio: [typed === undefined ? "ignore" : "pipe", "pipe", "ignore"], detached: true, ...(cwd ? { cwd } : {}) });
    if (typed !== undefined) child.stdin?.end(typed);
    const finish = (lines: string[] | null): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.stdout?.destroy();
      child.unref();
      resolve(lines);
    };
    const timer = setTimeout(() => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        // The shell and its group are already gone.
      }
      finish(null);
    }, ms);
    child.stdout?.on("data", (chunk: Buffer) => void (out += chunk.toString("utf8")));
    child.on("error", () => finish(null));
    child.on("close", () => finish(probeLines(out)));
  });
}

const ANSI = /\x1b(?:[\]kPX^_][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-9;?]*[ -/]*[@-~]|[@-Z\\-_])/g;

const quoted = (s: string): string => `'${s.replace(/'/g, "'\\''")}'`;

function probeArgv(shell: string, script: string, args: readonly string[]): string[] {
  const fish = basename(shell) === "fish";
  return [shell, "-ilc", `echo ${PROBE_MARK}; ${script}`, ...(fish ? [] : ["kiwi-probe"]), ...args];
}

function onTerminal(argv: readonly string[], platform: NodeJS.Platform = process.platform): string[] {
  return platform === "darwin" ? ["script", "-q", "/dev/null", ...argv] : ["script", "-q", "-e", "-c", argv.map(quoted).join(" "), "/dev/null"];
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export async function loginEnvNames(shell: string, dir: string, env: Record<string, string | undefined> = process.env, ms = READ_MS): Promise<string[] | null> {
  const typed = ` unset HISTFILE; echo ${PROBE_MARK}; awk 'BEGIN { for (k in ENVIRON) print k }'; echo ${PROBE_END}; exit\n`;
  const zsh = basename(shell) === "zsh";
  const quiet = { HISTFILE: "/dev/null", HISTCONTROL: "ignorespace" };
  const lines = await readAfterMark(
    onTerminal([shell, "-il", ...(zsh ? ["-o", "histignorespace"] : [])]),
    { ...env, ...quiet, SHELL: "/bin/sh", TERM: env.TERM && env.TERM !== "dumb" ? env.TERM : "xterm-256color" },
    ms,
    dir,
    typed,
  );
  const names = lines ? lines.filter((n) => ENV_NAME.test(n)) : [];
  return names.includes("PATH") ? names : null;
}

export type CommandKind = "executable" | "function" | "alias" | "builtin" | "missing";

export function commandKindFrom(shell: string, said: readonly string[]): CommandKind {
  const line = (said[0] ?? "").trim();
  const name = basename(shell);
  if (name === "zsh") {
    const kind = line.slice(line.lastIndexOf(":") + 1).trim();
    return kind === "command" || kind === "hashed" ? "executable" : kind === "function" ? "function" : kind === "alias" ? "alias" : kind === "builtin" || kind === "reserved" ? "builtin" : "missing";
  }
  if (name === "bash" || name === "fish")
    return line === "file" ? "executable" : line === "function" ? "function" : line === "alias" ? "alias" : line === "builtin" || line === "keyword" ? "builtin" : "missing";
  if (!line) return "missing";
  if (line.startsWith("/")) return "executable";
  return line.startsWith("alias ") ? "alias" : "function";
}

export async function commandKind(shell: string, command: string, env: Record<string, string | undefined> = process.env, ms = READ_MS): Promise<CommandKind | null> {
  const name = basename(shell);
  const script = name === "zsh" ? 'whence -w -- "$1"' : name === "bash" ? 'type -t -- "$1"' : name === "fish" ? "type -t -- $argv[1]" : 'command -v -- "$1"';
  const lines = await readAfterMark(probeArgv(shell, script, [command]), { ...env, TERM: "dumb" }, ms);
  return lines ? commandKindFrom(shell, lines) : null;
}
