import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface TermTheme {
  fg: string;
  bg: string;
  cursor: string;
}

const HEX = /^#[0-9a-f]{6}$/;

export function readTermTheme(v: unknown): TermTheme | null {
  if (!v || typeof v !== "object") return null;
  const r = v as Record<string, unknown>;
  const hex = (x: unknown): string | null => (typeof x === "string" && HEX.test(x.toLowerCase()) ? x.toLowerCase() : null);
  const fg = hex(r.fg);
  const bg = hex(r.bg);
  const cursor = hex(r.cursor) ?? fg;
  return fg && bg && cursor ? { fg, bg, cursor } : null;
}

export const themeFile = (dir: string): string => join(dir, "theme.json");

export function loadTheme(dir: string): TermTheme | null {
  try {
    return readTermTheme(JSON.parse(readFileSync(themeFile(dir), "utf8")));
  } catch {
    // No theme sent yet, or one nobody can read: tmux answers no colour query until the app sends one.
    return null;
  }
}

export function saveTheme(dir: string, theme: TermTheme): void {
  const file = themeFile(dir);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(theme)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

/** What tmux answers a program's colour queries with (OSC 10, 11, 12 and the colour scheme, DSR 996), and what it tells one that asked for theme reports (mode 2031) when it changes. */
export const themeCommands = (t: TermTheme): string[][] => [
  ["set-option", "-g", "window-style", `fg=${t.fg},bg=${t.bg}`],
  ["set-option", "-g", "cursor-colour", t.cursor],
];

export const rgbOf = (hex: string): [number, number, number] => [Number.parseInt(hex.slice(1, 3), 16), Number.parseInt(hex.slice(3, 5), 16), Number.parseInt(hex.slice(5, 7), 16)];
