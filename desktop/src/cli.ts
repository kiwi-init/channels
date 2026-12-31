// The kiwi CLI on the app's own computer is the app's to keep: the agents here run it, and nobody
// should have to install or update it by hand. On every start the app puts the kiwi it ships with
// where the install script does (~/.kiwi/bin/kiwi), whenever that one is missing or older (never a
// downgrade: a newer one someone installed stays), and makes sure a shell finds it as plain `kiwi`.
//
// Installs are versioned: each kiwi lives at ~/.kiwi/versions/<version>/kiwi and ~/.kiwi/bin/kiwi is a
// link to one of them. A new version is unpacked into its own folder and must run and say its version
// there before the link moves to it, and the version the link pointed at stays until a later one
// replaces it, so a daemon or agent started from it keeps a file to restart from. (Windows, where a
// symlink needs developer mode, gets a hard link to the checked binary instead, and a copy only where
// the two folders can't share one file.)

import { execFile, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import zlib from "node:zlib";
import { ensureOnPath as ensureShellPath } from "@kiwi/core/node/shell-path.ts";
import { compareVersions } from "@kiwi/core/versions.ts";
import { childEnv } from "./child-env.ts";

/** Where the CLI lives: the install script's place (KIWI_INSTALL moves both). */
export function cliPath(): string {
  return path.join(process.env["KIWI_INSTALL"] || path.join(os.homedir(), ".kiwi", "bin"), process.platform === "win32" ? "kiwi.exe" : "kiwi");
}

const PROBE_MS = 5_000;

const exeName = (name: string): string => (process.platform === "win32" ? `${name}.exe` : name);

/**
 * The app carries the Rust CLI (resources/channels[.exe].zst) instead of the TypeScript kiwi: it is
 * installed as versions/<version>/channels, and bin holds channels, chn and kiwi (the old name, one
 * more release) all pointing at it.
 */
function rustBundle(bundled: string): boolean {
  return /^channels(\.exe)?(\.zst)?$/.test(path.basename(bundled));
}

/** The Rust CLI's other names beside bin/kiwi: bin/channels and bin/chn. */
function otherNames(dest: string): string[] {
  return ["channels", "chn"].map((n) => path.join(path.dirname(dest), exeName(n)));
}

/** bin/channels and bin/chn point where bin/kiwi does (a Rust CLI installed before them, or by an older app). */
async function linkOtherNames(exe: string, dest: string): Promise<void> {
  for (const other of otherNames(dest)) if (path.resolve(linked(other) ?? "") !== path.resolve(exe) || process.platform === "win32") await point(exe, other);
}

const SLOW = Symbol("slow");

type Said = { kind: "rust"; version: string } | { kind: "typescript"; version: string } | { kind: "unknown"; version: string };

const VERSION_WORD = /^[0-9][0-9A-Za-z.+-]*$/;

function readSaid(stdout: string): Said | null {
  const text = stdout.trim();
  for (const line of text.split(/\r?\n/)) {
    const rust = /^channels (\S+)$/.exec(line.trim());
    if (rust?.[1]) return { kind: "rust", version: rust[1] };
  }
  if (VERSION_WORD.test(text)) return { kind: "typescript", version: text };
  const version = text.split(/\s+/).at(-1);
  return version ? { kind: "unknown", version } : null;
}

/** What a kiwi binary says it is, null when it won't run, or SLOW when it hasn't answered in time. */
function said(bin: string, ms: number): Promise<Said | null | typeof SLOW> {
  return new Promise((resolve) => {
    if (quitting) return resolve(SLOW);
    const child = execFile(bin, ["--version"], { env: childEnv(), windowsHide: true }, (err, stdout) => {
      clearTimeout(late);
      working.delete(child);
      resolve(quitting ? SLOW : err ? null : readSaid(stdout));
    });
    working.add(child);
    const late = setTimeout(() => {
      resolve(SLOW);
      child.kill("SIGKILL");
      child.stdout?.destroy();
      child.stderr?.destroy();
    }, ms);
  });
}

async function versionOf(bin: string, ms: number): Promise<string | null | typeof SLOW> {
  const it = await said(bin, ms);
  return it === null || it === SLOW ? it : it.version;
}

function brewPrefixes(): string[] {
  return [...new Set([process.env["HOMEBREW_PREFIX"], "/opt/homebrew", "/home/linuxbrew/.linuxbrew"].filter((p): p is string => !!p && path.isAbsolute(p)))];
}

export function homebrewKiwi(prefixes: readonly string[]): string | null {
  for (const prefix of prefixes) {
    const bin = path.join(prefix, "bin", "kiwi");
    try {
      if (fs.realpathSync(bin).startsWith(path.join(fs.realpathSync(prefix), "Cellar", "kiwi") + path.sep)) return bin;
    } catch {
      // No kiwi from Homebrew under this prefix.
    }
  }
  return null;
}

/**
 * A headless agent's kiwi shim that an older kiwi wrote over the CLI's place: two lines that exec one
 * binary, often a versioned app copy an update has since removed, or the launcher it replaced, which
 * then execs itself. Either way it's no installed kiwi, so it's replaced, not asked its version.
 */
export function agentShim(file: string): boolean {
  try {
    if (fs.statSync(file).size > 4096) return false;
    return /^#!\/bin\/sh\nexec [^\n]+ "\$@"\n$/.test(fs.readFileSync(file, "utf8"));
  } catch {
    return false;
  }
}

export interface KeptCli {
  path: string;
  version: string;
  updated: boolean;
  homebrew: boolean;
  unsure?: true;
}

/**
 * The CLI here at least as new as the app's: copies the bundled one into place (a new file renamed
 * over the old, so a daemon running the old one keeps running until it's restarted) when it's missing,
 * broken or older. Returns where it is and what version it is now. One too slow to say its version
 * (a loaded computer at login) may be newer, so it stays, marked unsure: the caller runs its own copy.
 */
export async function keepCli(bundled: string, bundledVersion: string, prefixes: readonly string[] = brewPrefixes(), probeMs: number = PROBE_MS, bun: string | null = null): Promise<KeptCli> {
  const brew = homebrewKiwi(prefixes);
  const brewVersion = brew ? await versionOf(brew, probeMs) : null;
  if (brew && typeof brewVersion === "string") return { path: brew, version: brewVersion, updated: false, homebrew: true };
  const dest = cliPath();
  const there = fs.existsSync(dest) && !agentShim(dest) ? await said(dest, probeMs) : null;
  if (there === SLOW) return { path: dest, version: bundledVersion, updated: false, homebrew: false, unsure: true };
  const was = there?.version ?? null;
  const otherCli = rustBundle(bundled) && there?.kind === "typescript";
  if (was && !otherCli && compareVersions(was, bundledVersion) >= 0) {
    // One install per computer: a newer kiwi installed on its own is folded into the versions folder.
    if (!linked(dest)) await adopt(dest, was).catch(() => undefined);
    const at = linked(dest);
    if (rustBundle(bundled) && at && there?.kind === "rust" && process.platform !== "win32") await linkOtherNames(at, dest).catch(() => undefined);
    return { path: dest, version: was, updated: false, homebrew: false };
  }
  const aside = otherCli && was ? await setAside(dest, was) : null;
  await installVersion(bundled, bundledVersion, dest, bun, aside);
  void tidy(dest);
  return { path: dest, version: bundledVersion, updated: true, homebrew: false };
}

/** The versions folder beside the CLI's folder: ~/.kiwi/versions for ~/.kiwi/bin. */
function versionsDir(bin: string = path.dirname(cliPath())): string {
  return path.join(path.dirname(bin), "versions");
}

/** A version as a folder name: a release's own (2026.12.12-rc.4), never a path. */
function versionFolder(version: string): string {
  if (!/^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/.test(version)) throw new Error(`kiwi version "${version}" can't name a folder`);
  return version;
}

interface Waits {
  probe: number;
  patient: number;
}

const WAITS: Waits = { probe: PROBE_MS, patient: 30_000 };

/** The kiwi at bin runs and says it is version, or this throws (one slow to start gets a longer wait). */
async function verify(bin: string, version: string, waits: Waits = WAITS): Promise<void> {
  let said = await versionOf(bin, waits.probe);
  if (said === SLOW) said = await versionOf(bin, waits.patient);
  if (said === SLOW) throw new Error(`the kiwi at ${bin} didn't say its version within ${waits.patient / 1000} s`);
  if (said === null) throw new Error(`the kiwi at ${bin} doesn't run`);
  // An app may know its version without the -rc.N its kiwi prints (or the other way round).
  if (said !== version && !said.startsWith(`${version}-`) && !version.startsWith(`${said}-`)) throw new Error(`the kiwi at ${bin} says it is ${said}, not ${version}`);
}

/** Where the link points now, as a full path, or null when dest is a plain file or missing. */
function linked(dest: string): string | null {
  try {
    return path.resolve(path.dirname(dest), fs.readlinkSync(dest));
  } catch {
    return null;
  }
}

/**
 * Puts version into ~/.kiwi/versions/<version>/, checks it runs and says that version there, and only
 * then points dest at it, in one rename (a link on macOS and Linux, a hard link on Windows). The version
 * dest pointed at before stays; older ones go. Anything that fails leaves dest as it was.
 */
async function installVersion(bundled: string, version: string, dest: string, bun: string | null = null, aside: string | null = null): Promise<string> {
  const exe = await versioned(bundled, version, dest, bun);
  const root = versionsDir(path.dirname(dest));
  const folder = path.dirname(exe);
  const was = linked(dest);
  if (path.resolve(was ?? "") !== path.resolve(exe)) await point(exe, dest);
  if (rustBundle(bundled)) await linkOtherNames(exe, dest);
  await prune(root, [folder, was ? path.dirname(was) : null, aside]);
  return exe;
}

async function setAside(dest: string, version: string): Promise<string> {
  const at = linked(dest);
  if (at) return path.dirname(at);
  const hash = await digest(dest);
  const root = versionsDir(path.dirname(dest));
  for (const name of [version, `${version}+${hash.slice(0, 12)}`]) {
    const folder = path.join(root, versionFolder(name));
    const exe = path.join(folder, path.basename(dest));
    if (!fs.existsSync(exe)) {
      await makeDir(folder);
      await copyWhole(dest, exe);
      return folder;
    }
    if ((await digest(exe)) === hash) return folder;
  }
  throw new Error(`the kiwi at ${dest} wasn't replaced: ${root} already holds other files under its version ${version}`);
}

async function digest(file: string): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(fs.createReadStream(file), hash);
  return hash.digest("hex");
}

async function copyWhole(from: string, to: string): Promise<void> {
  const tmp = `${to}.aside-${process.pid}-${randomUUID()}`;
  try {
    await fs.promises.copyFile(from, tmp);
    if (process.platform !== "win32") await fs.promises.chmod(tmp, 0o755);
    await fs.promises.rename(tmp, to);
  } catch (e) {
    await fs.promises.rm(tmp, { force: true });
    throw e;
  }
}

const PRIVATE_HOME = 0o700;

async function makeDir(dir: string, depth: number = 0, mode?: number): Promise<void> {
  try {
    await fs.promises.mkdir(dir, { recursive: true, mode });
  } catch (e) {
    const target = depth < 8 ? danglingTarget(dir) : null;
    if (!target) throw e;
    await makeDir(target, depth + 1, PRIVATE_HOME);
    await makeDir(dir, depth + 1, mode);
  }
}

function danglingTarget(dir: string): string | null {
  for (let at = path.resolve(dir); ; at = path.dirname(at)) {
    const target = linked(at);
    if (target && !fs.existsSync(at)) return target;
    if (path.dirname(at) === at) return null;
  }
}

/** A kiwi installed as a plain file at dest moves into versions/<version>/ and dest becomes its link. */
async function adopt(dest: string, version: string): Promise<void> {
  if (process.platform === "win32") return;
  const folder = path.join(versionsDir(path.dirname(dest)), versionFolder(version));
  const exe = path.join(folder, path.basename(dest));
  await makeDir(folder);
  await fs.promises.copyFile(dest, exe);
  await fs.promises.chmod(exe, 0o755);
  await verify(exe, version);
  await point(exe, dest);
}

/**
 * The app's own kiwi, unpacked and checked in its versions folder (versions/<version>/kiwi), without
 * moving the link: the copy the app runs before (or instead of) the installed kiwi, and the same file
 * the link points at once it's installed, so the computer holds one copy, not two.
 */
export async function versioned(bundled: string, version: string, dest: string = cliPath(), bun: string | null = null, waits: Waits = WAITS): Promise<string> {
  const folder = path.join(versionsDir(path.dirname(dest)), versionFolder(version));
  const exe = path.join(folder, rustBundle(bundled) ? exeName("channels") : path.basename(dest));
  const busy = checking.get(exe);
  if (busy) return busy;
  const done = checked(bundled, version, dest, bun, waits, folder, exe).finally(() => checking.delete(exe));
  checking.set(exe, done);
  return done;
}

const checking = new Map<string, Promise<string>>();

async function checked(bundled: string, version: string, dest: string, bun: string | null, waits: Waits, folder: string, exe: string): Promise<string> {
  if (
    fs.existsSync(exe) &&
    (await verify(exe, version, waits).then(
      () => true,
      () => false,
    ))
  )
    return exe;
  if (quitting) throw new Error(`the kiwi at ${exe} wasn't installed: Channels is quitting`);
  const fresh = !fs.existsSync(folder);
  const next = path.join(folder, `new-${process.pid}-${randomUUID()}-${path.basename(exe)}`);
  unfinished.add(next);
  try {
    await place(bundled, next, bun, dest);
    await verify(next, version, waits);
    await fs.promises.rename(next, exe);
  } catch (e) {
    await fs.promises.rm(next, { force: true }).catch(() => undefined);
    if (fresh) await fs.promises.rmdir(folder).catch(() => undefined);
    throw e;
  } finally {
    unfinished.delete(next);
  }
  return exe;
}

async function point(exe: string, dest: string): Promise<void> {
  await makeDir(path.dirname(dest));
  const tmp = `${dest}.link-${process.pid}-${randomUUID()}`;
  try {
    if (process.platform === "win32") await fs.promises.link(exe, tmp).catch(() => fs.promises.copyFile(exe, tmp));
    else await fs.promises.symlink(exe, tmp);
    await fs.promises.rename(tmp, dest);
  } catch (e) {
    await fs.promises.rm(tmp, { force: true });
    throw e;
  }
}

/** Removes every version folder but the ones kept (the one installed and the one it replaced). */
async function prune(root: string, keep: readonly (string | null)[]): Promise<void> {
  const kept = new Set(keep.filter((k): k is string => !!k).map((k) => path.resolve(k)));
  let names: string[];
  try {
    names = await fs.promises.readdir(root);
  } catch {
    return;
  }
  for (const name of names) {
    const dir = path.join(root, name);
    if (!kept.has(path.resolve(dir))) await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

const placing = new Map<string, Promise<void>>();

export function place(bundled: string, dest: string, bun: string | null = null, self: string = dest): Promise<void> {
  const busy = placing.get(dest);
  if (busy) return busy;
  const done = unpack(bundled, dest, bun, self).finally(() => placing.delete(dest));
  placing.set(dest, done);
  return done;
}

const CLI_EXTERNAL = ["node-liblzma", "@mongodb-js/zstd"];

const CHILD_ENV = (): NodeJS.ProcessEnv => ({ PATH: "/usr/bin:/bin", HOME: os.homedir(), TMPDIR: os.tmpdir() });

const working = new Set<ChildProcess>();
const unfinished = new Set<string>();
let quitting = false;

export function stopCliWork(): void {
  quitting = true;
  for (const child of working) child.kill("SIGKILL");
  for (const tmp of unfinished) for (const file of [tmp, `${tmp}.cstemp`]) fs.rmSync(file, { force: true });
}

function run(file: string, args: string[], what: string): Promise<void> {
  return new Promise((resolve, reject) => {
    if (quitting) return reject(new Error(`${what}: Channels is quitting`));
    const child = execFile(file, args, { timeout: 120_000, cwd: "/", env: CHILD_ENV(), windowsHide: true }, (err, _out, stderr) => {
      working.delete(child);
      if (err) reject(new Error(`${what}: ${stderr.trim() || err.message}`));
      else resolve();
    });
    working.add(child);
  });
}

async function compile(bundle: string, out: string): Promise<void> {
  await run(
    process.execPath,
    ["build", "--compile", "--no-macros", "--no-compile-autoload-bunfig", "--no-compile-autoload-dotenv", bundle, "--outfile", out, ...CLI_EXTERNAL.flatMap((e) => ["--external", e])],
    `the kiwi CLI didn't build from ${bundle}`,
  );
  if (process.platform === "darwin") await run("/usr/bin/codesign", ["--force", "--sign", "-", out], "codesign failed");
  await run(out, ["--version"], "the kiwi CLI built from the app doesn't run");
}

export function appBun(execPath: string = process.execPath, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string | null {
  if (platform === "win32" || env["APPIMAGE"] || process.versions.electron) return null;
  const at = path.resolve(execPath);
  if (platform === "darwin" && (at.includes("/AppTranslocation/") || at.startsWith("/Volumes/"))) return null;
  return at;
}

export function launcherScript(bun: string, cli: string, self: string): string {
  const q = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
  return [
    "#!/bin/sh",
    `bun=${q(bun)}`,
    `cli=${q(cli)}`,
    // kiwi takes KIWI_LAUNCHER out of its environment as it starts, so finding it set here means
    // a launcher started this one without kiwi running in between: a launcher whose Bun is a
    // launcher again would exec itself forever. It stops instead, and says why.
    'if [ -n "${KIWI_LAUNCHER:-}" ] || [ "$bun" -ef "$0" ] || [ "$cli" -ef "$0" ]; then',
    `  echo ${q("kiwi: this launcher would start itself again, not kiwi. Open Channels again to repair it, or install kiwi on its own: curl -fsSL https://channels.kiwiinit.com/install | sh")} >&2`,
    "  exit 126",
    "fi",
    'if [ ! -x "$bun" ] || [ ! -f "$cli" ]; then',
    `  echo ${q("kiwi: the Channels app this kiwi runs on was moved or removed. Open Channels again, or install kiwi on its own: curl -fsSL https://channels.kiwiinit.com/install | sh")} >&2`,
    "  exit 127",
    "fi",
    "here=$(pwd) || here=/",
    "cd / || exit 1",
    `KIWI_LAUNCHER=${q(self)}`,
    'KIWI_LAUNCHER_CWD="$here"',
    "export KIWI_LAUNCHER KIWI_LAUNCHER_CWD",
    'exec "$bun" --no-env-file --no-install "$cli" "$@"',
    "",
  ].join("\n");
}

function same(a: string, b: string): boolean {
  try {
    const x = fs.statSync(a);
    const y = fs.statSync(b);
    return x.dev === y.dev && x.ino === y.ino;
  } catch {
    return path.resolve(a) === path.resolve(b);
  }
}

async function launch(bun: string, bundled: string, out: string, dest: string, self: string): Promise<void> {
  if (same(bun, dest) || same(bundled, dest) || same(bun, self) || same(bundled, self)) throw new Error(`the kiwi launcher at ${dest} would start itself (its Bun is ${bun}, its CLI ${bundled})`);
  await fs.promises.writeFile(out, launcherScript(bun, path.resolve(bundled), self), { mode: 0o755 });
  await run(out, ["--version"], "the kiwi CLI on the app's Bun doesn't run");
}

async function unpack(bundled: string, dest: string, bun: string | null, self: string): Promise<void> {
  if (quitting) throw new Error("Channels is quitting");
  await makeDir(path.dirname(dest));
  const tmp = `${dest}.new-${process.pid}-${randomUUID()}`;
  unfinished.add(tmp);
  try {
    if (bundled.endsWith(".js")) await (bun ? launch(bun, bundled, tmp, dest, self) : compile(bundled, tmp));
    else if (bundled.endsWith(".zst")) await pipeline(fs.createReadStream(bundled), zlib.createZstdDecompress(), fs.createWriteStream(tmp));
    else await fs.promises.copyFile(bundled, tmp);
    if (process.platform !== "win32") await fs.promises.chmod(tmp, 0o755);
    await fs.promises.rename(tmp, dest);
  } catch (e) {
    await fs.promises.rm(tmp, { force: true });
    await fs.promises.rm(`${tmp}.cstemp`, { force: true });
    throw e;
  } finally {
    unfinished.delete(tmp);
  }
}

function tidy(bin: string): Promise<void> {
  return new Promise((resolve) => {
    execFile(bin, ["cleanup", "--quiet"], { timeout: 15_000, env: childEnv(), windowsHide: true }, () => resolve());
  });
}

/**
 * A shell finds `kiwi`: unless the shell's own profile already names the CLI's folder (the app, the
 * install script or the person put it there), one marked line is added to it, once. Returns the file
 * it changed, if any. Shared with the install script's logic and `kiwi setup` (src/shell-path.ts).
 */
export function ensureOnPath(note: (line: string) => void): string | null {
  const dir = path.dirname(cliPath());
  try {
    return ensureShellPath({ dir, mark: "# Added by the Channels app: it keeps the kiwi CLI in ~/.kiwi/bin current." });
  } catch (e) {
    // A profile the app can't write (read-only, or linked into a store another tool manages) is the person's to edit: kiwi stays in its folder either way.
    note(`${dir} wasn't added to PATH in your shell profile (${(e as Error).message}); add it there yourself to run kiwi from a terminal`);
    return null;
  }
}
