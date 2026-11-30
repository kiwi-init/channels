import path from "node:path";

export const TMUX_VERSION = "3.8";
export const GHOSTTY_VT_VERSION = "1.0.2";

export const OWN_TMUX_DIR = "tmux";
export const OWN_GHOSTTY_VT_DIR = "ghostty-vt";
export const OWN_TMUX = /^tmux-(\d+)\.(\d+)([a-z]?)$/;

export function ghosttyVtFile(platform: string = process.platform): string {
  return platform === "darwin" ? "libghostty-vt.dylib" : "libghostty-vt.so";
}

export function ownTmuxPath(home: string, version: string): string {
  return path.join(home, OWN_TMUX_DIR, `tmux-${version}`);
}

export function ownGhosttyVtPath(home: string, platform: string = process.platform): string {
  return path.join(home, OWN_GHOSTTY_VT_DIR, ghosttyVtFile(platform));
}
