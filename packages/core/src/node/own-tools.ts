import path from "node:path";

export const TMUX_VERSION = "3.8";
export const GHOSTTY_VT_VERSION = "1.0.2";
export const KIWI_VT_ABI = 2;

export const OWN_TMUX_DIR = "tmux";
export const OWN_VT_DIR = "kiwi-vt";
export const OWN_TMUX_SOCKET = "channels.sock";
export const OWN_TMUX = /^tmux-(\d+)\.(\d+)([a-z]?)$/;

export function vtLibraryFile(platform: string = process.platform): string {
  return platform === "darwin" ? "libkiwi-vt.dylib" : "libkiwi-vt.so";
}

export function ownTmuxPath(home: string, version: string): string {
  return path.join(home, OWN_TMUX_DIR, `tmux-${version}`);
}

export function ownVtPath(home: string, platform: string = process.platform): string {
  return path.join(home, OWN_VT_DIR, vtLibraryFile(platform));
}

export function ownTmuxSocketPath(home: string): string {
  return path.join(home, OWN_TMUX_DIR, OWN_TMUX_SOCKET);
}
