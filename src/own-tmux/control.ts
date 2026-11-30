const BACKSLASH = 0x5c;
const SPACE = 0x20;
const enc = new TextEncoder();
const dec = new TextDecoder();
const OUTPUT = enc.encode("%output ");
const EXTENDED = enc.encode("%extended-output ");
const PANE = /^%\d{1,10}$/;
const GUARD = /^%(begin|end|error) (\d+) (\d+) (\d+)$/;
const WINDOW = /^%(window-add|window-close|unlinked-window-close|unlinked-window-add) (@\d+)$/;
const LAYOUT = /^%layout-change (@\d+) (\S+)/;
const EXIT = /^%exit(?: (.*))?$/;
const LEAF = /(\d+)x(\d+),\d+,\d+,(\d+)(?=[,\]}]|$)/g;
const UNSAFE = /[\n\r]/;

export type ControlEvent =
  | { kind: "output"; pane: string; data: Uint8Array }
  | { kind: "begin" | "end" | "error"; number: number; mine: boolean }
  | { kind: "window-add" | "window-close"; window: string }
  | { kind: "layout"; window: string; panes: PaneSize[] }
  | { kind: "exit"; reason: string }
  | { kind: "line"; line: string };

export interface PaneSize {
  pane: string;
  cols: number;
  rows: number;
}

const isOctal = (b: number | undefined): b is number => b !== undefined && b >= 0x30 && b <= 0x37;

function unescape(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(bytes.length);
  let n = 0;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!;
    const [x, y, z] = [bytes[i + 1], bytes[i + 2], bytes[i + 3]];
    if (b === BACKSLASH && isOctal(x) && isOctal(y) && isOctal(z)) {
      out[n++] = ((x - 0x30) << 6) | ((y - 0x30) << 3) | (z - 0x30);
      i += 3;
    } else out[n++] = b;
  }
  return out.subarray(0, n);
}

const startsWith = (line: Uint8Array, prefix: Uint8Array): boolean => line.length >= prefix.length && prefix.every((b, i) => line[i] === b);

function output(line: Uint8Array): ControlEvent | null {
  const extended = startsWith(line, EXTENDED);
  if (!extended && !startsWith(line, OUTPUT)) return null;
  const from = extended ? EXTENDED.length : OUTPUT.length;
  const space = line.indexOf(SPACE, from);
  if (space < 0) return null;
  const pane = dec.decode(line.subarray(from, space));
  if (!PANE.test(pane)) return null;
  if (!extended) return { kind: "output", pane, data: unescape(line.subarray(space + 1)) };
  for (let i = space + 1; i + 2 < line.length; i++) if (line[i] === SPACE && line[i + 1] === 0x3a && line[i + 2] === SPACE) return { kind: "output", pane, data: unescape(line.subarray(i + 3)) };
  return null;
}

export function layoutPanes(layout: string): PaneSize[] {
  return [...layout.matchAll(LEAF)].map((m) => ({ pane: `%${m[3]}`, cols: Number(m[1]), rows: Number(m[2]) }));
}

export function parseControl(bytes: Uint8Array): ControlEvent {
  const out = output(bytes);
  if (out) return out;
  const line = dec.decode(bytes);
  const guard = GUARD.exec(line);
  if (guard) return { kind: guard[1] as "begin" | "end" | "error", number: Number(guard[3]), mine: (Number(guard[4]) & 1) === 1 };
  const window = WINDOW.exec(line);
  if (window) return { kind: window[1]!.endsWith("add") ? "window-add" : "window-close", window: window[2]! };
  const layout = LAYOUT.exec(line);
  if (layout) return { kind: "layout", window: layout[1]!, panes: layoutPanes(layout[2]!) };
  const exit = EXIT.exec(line);
  if (exit) return { kind: "exit", reason: exit[1] ?? "" };
  return { kind: "line", line };
}

export function tmuxQuote(arg: string): string {
  if (UNSAFE.test(arg)) throw new Error("a tmux command argument can't hold a newline");
  return `"${arg.replace(/[\\"$]/g, (c) => `\\${c}`)}"`;
}

export function tmuxCommand(argv: readonly string[]): string {
  return argv.map(tmuxQuote).join(" ");
}

export interface PaneLook {
  cols: number;
  rows: number;
  cursorX: number;
  cursorY: number;
  cursorShown: boolean;
  alternate: boolean;
  appCursor: boolean;
  appKeypad: boolean;
  title: string;
}

export const PANE_FORMAT = [
  "#{pane_id}",
  "#{window_id}",
  "#{pane_width}",
  "#{pane_height}",
  "#{cursor_x}",
  "#{cursor_y}",
  "#{cursor_flag}",
  "#{alternate_on}",
  "#{keypad_cursor_flag}",
  "#{keypad_flag}",
  "#{pane_dead}",
  "#{pane_title}",
].join("\t");

export interface ListedPane extends PaneLook {
  pane: string;
  window: string;
  dead: boolean;
}

export function listedPane(line: string): ListedPane | null {
  const [pane, window, cols, rows, x, y, shown, alt, appCursor, appKeypad, dead, ...title] = line.split("\t");
  if (!pane || !PANE.test(pane) || !window?.startsWith("@")) return null;
  const n = (s: string | undefined): number => (/^\d+$/.test(s ?? "") ? Number(s) : 0);
  return {
    pane,
    window,
    cols: n(cols),
    rows: n(rows),
    cursorX: n(x),
    cursorY: n(y),
    cursorShown: shown === "1",
    alternate: alt === "1",
    appCursor: appCursor === "1",
    appKeypad: appKeypad === "1",
    dead: dead === "1",
    title: title.join("\t"),
  };
}

const ESC = "\x1b";

export function seedBytes(look: PaneLook, screen: readonly string[], main: readonly string[] | null = null): string {
  const parts: string[] = [];
  if (look.alternate && main) parts.push(main.join("\r\n"), `${ESC}[0m${ESC}[?1049h${ESC}[H${ESC}[2J`);
  parts.push(screen.join("\r\n"), `${ESC}[0m`);
  parts.push(`${ESC}[${look.cursorY + 1};${look.cursorX + 1}H`);
  if (!look.cursorShown) parts.push(`${ESC}[?25l`);
  if (look.appCursor) parts.push(`${ESC}[?1h`);
  if (look.appKeypad) parts.push(`${ESC}=`);
  if (look.title) parts.push(`${ESC}]2;${look.title.replace(/[\x00-\x1f\x7f]/g, "")}${ESC}\\`);
  return parts.join("");
}
