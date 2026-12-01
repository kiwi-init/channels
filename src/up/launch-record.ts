import { basename } from "node:path";
import type { LaunchRecord, SeatRecord } from "../config/file.ts";

export type LaunchView =
  | { kind: "unrecorded"; launcher: string[] | null }
  | { kind: "ready"; args: string[]; launcher: string[] | null; vars: string[]; checked: boolean }
  | { kind: "needs-launcher"; vars: string[] }
  | { kind: "not-replayable"; flags: string[] };

const REPLAYED_SWITCHES: ReadonlySet<string> = new Set(["--dangerously-skip-permissions", "--allow-dangerously-skip-permissions"]);

const REPLAYED_VALUES: ReadonlySet<string> = new Set(["--permission-mode", "--model", "--effort", "--allowedTools", "--allowed-tools", "--disallowedTools", "--disallowed-tools", "--tools"]);

const DROPPED_SWITCHES: ReadonlySet<string> = new Set(["-c", "--continue", "-p", "--print"]);

const DROPPED_VALUES: ReadonlySet<string> = new Set(["--session-id"]);

const DROPPED_OPTIONAL_VALUES: ReadonlySet<string> = new Set(["-r", "--resume"]);

const AMBIENT_NAMES: ReadonlySet<string> = new Set([
  "_",
  "PWD",
  "OLDPWD",
  "SHLVL",
  "TERM",
  "COLORTERM",
  "COLUMNS",
  "LINES",
  "TMUX",
  "TMUX_PANE",
  "STY",
  "WINDOW",
  "WINDOWID",
  "VTE_VERSION",
  "CLAUDECODE",
  "CLAUDE_PID",
  "CLAUDE_PROJECT_DIR",
  "CLAUDE_ENV_FILE",
  "NO_COLOR",
  "FORCE_COLOR",
  "AI_AGENT",
  "COREPACK_ENABLE_AUTO_PIN",
  "NoDefaultCurrentDirectoryInExePath",
  "OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE",
  "INVOCATION_ID",
  "JOURNAL_STREAM",
  "MANAGERPID",
  "MANAGERPIDFDID",
  "MEMORY_PRESSURE_WATCH",
  "MEMORY_PRESSURE_WRITE",
  "NOTIFY_SOCKET",
  "LISTEN_PID",
  "LISTEN_FDS",
  "LISTEN_FDNAMES",
  "DBUS_SESSION_BUS_ADDRESS",
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "XAUTHORITY",
  "DESKTOP_SESSION",
  "SESSION_MANAGER",
]);

const AMBIENT_PREFIXES: readonly string[] = [
  "TERM_",
  "KIWI_",
  "CLAUDE_CODE_",
  "SSH_",
  "SYSTEMD_",
  "XDG_",
  "KDE_",
  "GNOME_",
  "GTK_",
  "QT_",
  "KONSOLE_",
  "KITTY_",
  "WEZTERM_",
  "ALACRITTY_",
  "ITERM_",
  "GHOSTTY_",
  "LC_",
];

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

const LAUNCHER_WORD = /^[\w@%+=:,./-]+$/;

const LAUNCH_NAMES_MAX = 400;

function isAmbient(name: string): boolean {
  return AMBIENT_NAMES.has(name) || AMBIENT_PREFIXES.some((p) => name.startsWith(p));
}

function claudeArgs(argv: readonly string[]): readonly string[] {
  const at = argv.findIndex((a) => basename(a) === "claude" || /cli\.m?js$/.test(a));
  return at < 0 ? argv.slice(1) : argv.slice(at + 1);
}

export function recordLaunch(argv: readonly string[], envNames: readonly string[]): LaunchRecord {
  const env = [...new Set(envNames.filter((n) => ENV_NAME.test(n)))].sort().slice(0, LAUNCH_NAMES_MAX);
  const args: string[] = [];
  const refused: string[] = [];
  const rest = claudeArgs(argv);
  let i = 0;
  while (i < rest.length) {
    const word = rest[i] ?? "";
    i++;
    if (word === "--") break;
    if (!word.startsWith("-")) continue;
    const eq = word.indexOf("=");
    const flag = eq > 0 ? word.slice(0, eq) : word;
    const inline = eq > 0 ? word.slice(eq + 1) : null;
    const next = (): string | null => {
      if (inline !== null) return inline;
      const v = rest[i];
      if (v === undefined || v.startsWith("-")) return null;
      i++;
      return v;
    };
    if (REPLAYED_SWITCHES.has(flag) && inline === null) args.push(flag);
    else if (REPLAYED_VALUES.has(flag)) {
      const v = next();
      if (v === null) refused.push(flag);
      else args.push(flag, v);
    } else if (DROPPED_SWITCHES.has(flag) && inline === null) continue;
    else if (DROPPED_VALUES.has(flag)) next();
    else if (DROPPED_OPTIONAL_VALUES.has(flag)) {
      if (inline === null && rest[i] !== undefined && !rest[i]?.startsWith("-")) i++;
    } else refused.push(flag);
  }
  return refused.length ? { kind: "not-replayable", flags: [...new Set(refused)], env } : { kind: "replayable", args, env };
}

const strings = (v: unknown): string[] | null => (Array.isArray(v) && v.every((s) => typeof s === "string") ? v : null);

export function readLaunch(x: unknown): LaunchRecord | null {
  if (typeof x !== "object" || x === null || !("kind" in x) || !("env" in x)) return null;
  const env = strings(x.env);
  if (!env || !env.every((n) => ENV_NAME.test(n))) return null;
  if (x.kind === "replayable" && "args" in x) {
    const args = strings(x.args);
    return args ? { kind: "replayable", args, env } : null;
  }
  if (x.kind === "not-replayable" && "flags" in x) {
    const flags = strings(x.flags);
    return flags ? { kind: "not-replayable", flags, env } : null;
  }
  return null;
}

export function launcherWords(text: string): string[] | null {
  const words = text.trim().split(/\s+/).filter(Boolean);
  return words.length && words.every((w) => LAUNCHER_WORD.test(w)) ? words : null;
}

function launcherOf(b: SeatRecord): string[] | null {
  return typeof b.launcher === "string" ? launcherWords(b.launcher) : null;
}

export function addedNames(env: readonly string[], baseline: ReadonlySet<string>): string[] {
  return env.filter((n) => !baseline.has(n) && !isAmbient(n));
}

export function launchView(b: SeatRecord, baseline: ReadonlySet<string> | null): LaunchView {
  const launcher = launcherOf(b);
  const launch = readLaunch(b.launch);
  if (!launch) return { kind: "unrecorded", launcher };
  if (launch.kind === "not-replayable") return { kind: "not-replayable", flags: launch.flags };
  const vars = baseline ? addedNames(launch.env, baseline) : [];
  if (vars.length && !launcher) return { kind: "needs-launcher", vars };
  return { kind: "ready", args: launch.args, launcher, vars, checked: baseline !== null };
}

export function missingNames(wanted: readonly string[], now: readonly string[]): string[] {
  const have = new Set(now);
  return wanted.filter((n) => !have.has(n));
}
