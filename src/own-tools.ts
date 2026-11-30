import { accessSync, constants, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import { OWN_TMUX, OWN_TMUX_DIR, ownGhosttyVtPath } from "@kiwi/core/own-tools.ts";
import { home as kiwiHome } from "./config/paths.ts";

type Env = Record<string, string | undefined>;

function runnable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    // Missing or not executable: it can't be the tmux Kiwi runs.
    return false;
  }
}

function readable(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    // Missing: this place has no libghostty-vt.
    return false;
  }
}

export function ownTmuxes(home: string): string[] {
  let names: string[];
  try {
    names = readdirSync(join(home, OWN_TMUX_DIR));
  } catch {
    // No app has put its tmux in this home.
    return [];
  }
  const rank = (name: string): [number, number, string] => {
    const m = OWN_TMUX.exec(name);
    return m ? [Number(m[1]), Number(m[2]), m[3] ?? ""] : [-1, -1, ""];
  };
  return names
    .filter((name) => OWN_TMUX.test(name))
    .sort((a, b) => {
      const [x, y] = [rank(a), rank(b)];
      return y[0] - x[0] || y[1] - x[1] || y[2].localeCompare(x[2]);
    })
    .map((name) => join(home, OWN_TMUX_DIR, name))
    .filter(runnable);
}

export type Found = { path: string; from: "app" | "env" | "path" };

export function findTmux(home: string = kiwiHome(), env: Env = process.env): Found | null {
  const own = ownTmuxes(home)[0];
  if (own) return { path: own, from: "app" };
  const named = env["KIWI_TMUX"];
  if (named) {
    const bin = Bun.which(named, { PATH: env["PATH"] ?? "" });
    return bin ? { path: bin, from: "env" } : null;
  }
  const bin = Bun.which("tmux", { PATH: env["PATH"] ?? "" });
  return bin ? { path: bin, from: "path" } : null;
}

export function findGhosttyVt(home: string = kiwiHome(), env: Env = process.env): Found | null {
  const own = ownGhosttyVtPath(home);
  if (readable(own)) return { path: own, from: "app" };
  const named = env["KIWI_GHOSTTY_VT"];
  return named && readable(named) ? { path: named, from: "env" } : null;
}
