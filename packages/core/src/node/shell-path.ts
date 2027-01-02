// A shell finds `kiwi` without anyone editing a profile by hand. The install scripts, `kiwi setup` and
// the desktop app all do the same thing: unless the shell's profile already names the bin folder, one
// marked line goes at its end, once. The shell is $SHELL's (zsh, bash or fish); anything else gets
// ~/.profile. Windows keeps PATH in the registry instead, so this is a no-op there.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type ShellPathOptions = {
  /** The folder to put on PATH. Default: ~/.kiwi/bin, or KIWI_INSTALL. */
  dir?: string;
  /** The comment above the added line, saying who added it. */
  mark: string;
  env?: Record<string, string | undefined>;
  home?: string;
  platform?: NodeJS.Platform;
  /** Folders whose contents don't last. Default: the system's temp folders. */
  temps?: string[];
};

/** The bin folder the install script uses: KIWI_INSTALL, else ~/.kiwi/bin. */
export function binDir(env: Record<string, string | undefined> = process.env, home = os.homedir()): string {
  return env["KIWI_INSTALL"] || path.join(home, ".kiwi", "bin");
}

const IN_POSIX_QUOTES = /[\\"$`]/g;
const IN_FISH_QUOTES = /[\\"$]/g;

function escaped(p: string, special: RegExp): string {
  return p.replace(special, "\\$&");
}

function spellings(p: string): string[] {
  return [p, escaped(p, IN_POSIX_QUOTES), escaped(p, IN_FISH_QUOTES)];
}

function fishConfig(env: Record<string, string | undefined>, home: string): string {
  const config = env["XDG_CONFIG_HOME"];
  return path.join(config && path.isAbsolute(config) ? config : path.join(home, ".config"), "fish");
}

/** The profile a new shell reads, and the line that puts `dir` on its PATH. Written as $HOME/… when it's under home. */
export function profileFor(o: ShellPathOptions): { file: string; line: string } {
  const env = o.env ?? process.env;
  const home = o.home ?? os.homedir();
  const platform = o.platform ?? process.platform;
  const dir = o.dir ?? binDir(env, home);
  const underHome = dir === home || dir.startsWith(home + path.sep);
  const shown = (special: RegExp) => (underHome ? `$HOME${escaped(dir.slice(home.length), special)}` : escaped(dir, special));
  const sh = path.basename(env["SHELL"] || (platform === "darwin" ? "zsh" : "bash"));
  const file =
    sh === "zsh"
      ? path.join(env["ZDOTDIR"] || home, ".zshrc")
      : sh === "bash"
        ? path.join(home, platform === "darwin" ? ".bash_profile" : ".bashrc")
        : sh === "fish"
          ? path.join(fishConfig(env, home), "conf.d", "kiwi.fish")
          : path.join(home, ".profile");
  const line = sh === "fish" ? `fish_add_path -g "${shown(IN_FISH_QUOTES)}"` : `export PATH="${shown(IN_POSIX_QUOTES)}:$PATH"`;
  return { file, line };
}

/**
 * Adds the marked line to the shell's profile unless it already names the folder (as written, or as
 * $HOME/…). Returns the file it changed, or null when there was nothing to do.
 */
function real(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    // A folder not made yet: its nearest made parent decides where it lives.
    const up = path.dirname(p);
    return up === p ? p : path.join(real(up), path.basename(p));
  }
}

const TEMPS = [os.tmpdir(), "/tmp", "/var/tmp", "/var/folders"];

export function inTempFolder(p: string, temps: string[] = TEMPS): boolean {
  const at = real(path.resolve(p));
  return temps.some((t) => {
    const root = real(t);
    return at === root || at.startsWith(root + path.sep);
  });
}

export function ensureOnPath(o: ShellPathOptions): string | null {
  if ((o.platform ?? process.platform) === "win32") return null;
  const home = o.home ?? os.homedir();
  const dir = o.dir ?? binDir(o.env ?? process.env, home);
  const { file, line } = profileFor({ ...o, dir });
  if (inTempFolder(dir, o.temps) && !inTempFolder(file, o.temps)) return null;
  const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const rest = dir.startsWith(home + path.sep) ? dir.slice(home.length) : null;
  const named = [...spellings(dir), ...(rest ? spellings(rest).flatMap((r) => [`$HOME${r}`, `\${HOME}${r}`, `~${r}`]) : [])];
  if (named.some((d) => text.includes(d))) return null;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${text && !text.endsWith("\n") ? "\n" : ""}\n${o.mark}\n${line}\n`);
  return file;
}
