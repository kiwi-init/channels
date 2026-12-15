import { accessSync, closeSync, constants as fsConstants, existsSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { here, seatsNear, type Here, type NamedHookHarness } from "../seats.ts";
import { binDir } from "@kiwi/core/node/shell-path.ts";
import { VERSION } from "../version.ts";
import { asOption, channelOption } from "@kiwi/core/wake.ts";
import { bindingFor } from "./listeners.ts";
import { launcher } from "../launcher.ts";
import { SOURCE_HOOKS_ENV } from "./source-hooks.ts";

const MARK = "# kiwi";
export const EVENTS = { SessionStart: "session-start", UserPromptSubmit: "prompt", Stop: "stop" } as const;
export const LISTEN = "listen";
export const PERMISSION = "permission";
export const KIMI_STOP = "kimi-stop";
export const LISTEN_SECONDS = 7 * 24 * 3600;

export function stableBin(exe: string): string {
  // A versioned install (~/.kiwi/versions/<version>/kiwi) is reached through its link, ~/.kiwi/bin/kiwi,
  // which moves to each new version: the versioned file goes once two newer ones are installed, so
  // whatever starts kiwi again (hooks, restarted agents) names the link, and gets the newest kiwi.
  const v = /^(.*)[/\\]versions[/\\][^/\\]+[/\\](kiwi(?:\.exe)?)$/.exec(exe);
  if (v?.[1] && v[2] && existsSync(join(v[1], "bin", v[2]))) return join(v[1], "bin", v[2]);
  const m = /^(.*)\/Cellar\/([^/]+)\/[^/]+\/bin\/([^/]+)$/.exec(exe);
  if (!m?.[1] || !m[2] || !m[3]) return exe;
  for (const link of [join(m[1], "bin", m[3]), join(m[1], "opt", m[2], "bin", m[3])]) {
    try {
      if (realpathSync(link) === realpathSync(exe)) return link;
    } catch {
      // Not linked there: try the next place, else keep the Cellar path.
    }
  }
  return exe;
}

export type HookWrite = { kind: "wrote"; what: string } | { kind: "refused"; why: string };

class SourceHooks extends Error {}

export function sourceHooksRefused(env: Record<string, string | undefined> = process.env, main: string = Bun.main, via: string | null = launcher): string | null {
  if (via || !/\.(ts|js)$/.test(main) || env[SOURCE_HOOKS_ENV] === "1") return null;
  return `wrote no hooks: this kiwi runs from source (${main}), so its hooks would run this checkout and break once it moves. Install them with the installed kiwi (\`kiwi hooks install\`), or set ${SOURCE_HOOKS_ENV}=1 to write them from here`;
}

export function refuseFromSource(): void {
  const why = sourceHooksRefused();
  if (why) throw new SourceHooks(why);
}

export function writeHooks(install: () => string): HookWrite {
  const why = sourceHooksRefused();
  return why ? { kind: "refused", why } : { kind: "wrote", what: install() };
}

export function migrated(install: () => string): string | null {
  const done = writeHooks(install);
  if (done.kind === "wrote") return done.what;
  process.stderr.write(`kiwi: ${done.why}\n`);
  return null;
}

/**
 * The command that starts this kiwi again. An app update deletes the versioned binary a running
 * daemon was started from (kiwi-<version> in the app's data folder), and every agent the daemon
 * then restarted failed on the missing file. When this kiwi's own file is gone, the installed kiwi
 * (~/.kiwi/bin/kiwi) starts in its place.
 */
export function liveSelf(own: string[], installed: string = join(binDir(), "kiwi"), canRun: (file: string) => boolean = runnable): string[] {
  const first = own[0];
  if (!first || canRun(first) || !canRun(installed)) return own;
  return own.length > 1 && /\.(ts|js)$/.test(own[1]!) ? own : [installed];
}

export function selfArgv(): string[] {
  if (launcher) return liveSelf([launcher]);
  const compiled = !/\.(ts|js)$/.test(Bun.main);
  return compiled ? liveSelf([stableBin(process.execPath)]) : [Bun.which("bun") ?? process.execPath, Bun.main];
}

function selfCommand(): string {
  return selfArgv().map(shellQuote).join(" ");
}

export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

const KIWI_EXE = process.platform === "win32" ? "kiwi.exe" : "kiwi";

function installedBin(): string {
  return join(homedir(), ".kiwi", "bin", KIWI_EXE);
}

export const IDENTITY_ARG = "__kiwi-identity";

function selfFile(): string {
  return /\.(ts|js)$/.test(Bun.main) ? Bun.main : process.execPath;
}

export function selfIdentity(): string | null {
  try {
    const file = realpathSync(selfFile());
    const s = statSync(file);
    return `${VERSION} ${file} ${s.dev}:${s.ino} ${s.size} ${s.mtimeMs}`;
  } catch {
    return null;
  }
}

function selfRunnable(): boolean {
  if (launcher) return runnable(launcher);
  if (!/\.(ts|js)$/.test(Bun.main)) return runnable(process.execPath);
  try {
    return statSync(Bun.main).isFile() && runnable(Bun.which("bun") ?? process.execPath);
  } catch {
    return false;
  }
}

function installCandidates(): string[] {
  const found = [join(binDir(), KIWI_EXE), join(dirname(process.execPath), KIWI_EXE), Bun.which("kiwi")];
  return [...new Set(found.filter((p): p is string => typeof p === "string" && isAbsolute(p)))];
}

const PROBE_ENV = ["PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "TMPDIR", "TEMP", "TMP", "KIWI_HOME", "KIWI_INSTALL", "SystemRoot", "USERPROFILE", "PATHEXT", "COMSPEC"];
export const PROBE_MS = 5_000;
export const PROBE_TTL_MS = 30_000;
const probed = new Map<string, { id: string | null; at: number }>();

function probeIdentity(program: string): string | null {
  const env: Record<string, string> = {};
  for (const k of PROBE_ENV) {
    const v = process.env[k];
    if (v !== undefined) env[k] = v;
  }
  let dir: string | null = null;
  let fd: number | null = null;
  try {
    dir = mkdtempSync(join(tmpdir(), "kiwi-probe-"));
    const out = join(dir, "identity");
    fd = openSync(out, "w");
    const r = Bun.spawnSync([program, IDENTITY_ARG], { cwd: dir, env, stdin: "ignore", stdout: fd, stderr: "ignore", timeout: PROBE_MS, killSignal: "SIGKILL" });
    return r.exitCode === 0 ? readFileSync(out, "utf8").trim() || null : null;
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
    if (dir !== null) rmSync(dir, { recursive: true, force: true });
  }
}

function identityOf(program: string): string | null {
  let key: string;
  try {
    const s = statSync(program);
    key = `${program}\u0000${s.dev}:${s.ino}\u0000${s.size}\u0000${s.mtimeMs}`;
  } catch {
    return null;
  }
  const known = probed.get(key);
  if (known && Date.now() - known.at < PROBE_TTL_MS) return known.id;
  const id = probeIdentity(program);
  probed.set(key, { id, at: Date.now() });
  return id;
}

export function isOurHookCommand(command: string): boolean {
  for (const event of [...Object.values(EVENTS), LISTEN, PERMISSION, KIMI_STOP]) {
    const tail = ` hook ${event} ${MARK}`;
    if (command.endsWith(tail) && command.length > tail.length) return true;
  }
  return false;
}

function harnessFlag(harness: NamedHookHarness | undefined): string {
  return harness ? ` --harness ${harness}` : "";
}

export function hookCommand(arg: string, harness?: NamedHookHarness): string {
  return `${selfCommand()}${harnessFlag(harness)} hook ${arg} ${MARK}`;
}

function runnable(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function isOurHook(command: unknown, arg: string, harness?: NamedHookHarness): boolean {
  if (typeof command !== "string") return false;
  if (command === hookCommand(arg, harness)) return selfRunnable();
  const named = installCandidates().find((p) => command === `${shellQuote(p)}${harnessFlag(harness)} hook ${arg} ${MARK}`);
  if (named === undefined || !runnable(named)) return false;
  const self = selfIdentity();
  return self !== null && identityOf(named) === self;
}

export function mcBin(): string {
  if (Bun.which("kiwi")) return "kiwi";
  const installed = installedBin();
  if (existsSync(installed)) return installed;
  return selfCommand();
}

export function mcFor(alias: string, as: string, dir = process.cwd(), who?: Here): string {
  const b = bindingFor(dir, { ...(who ? { who } : {}), claim: false });
  const mine = b?.alias === alias && b.as === as && (b.session ? b.session === (who ?? here()).session : seatsNear(dir).length === 1);
  return mine ? mcBin() : `${mcBin()} ${channelOption(alias)} ${asOption(as)}`;
}
