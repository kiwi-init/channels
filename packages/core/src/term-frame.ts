export const TERM_FLAG = {
  bold: 1 << 0,
  italic: 1 << 1,
  faint: 1 << 2,
  blink: 1 << 3,
  inverse: 1 << 4,
  invisible: 1 << 5,
  strikethrough: 1 << 6,
  overline: 1 << 7,
  underline: 0x7 << 8,
} as const;

type TermCursorStyle = "bar" | "block" | "underline" | "hollow";

export interface TermCell {
  text: string;
  width: 0 | 1 | 2;
  fg: number | null;
  bg: number | null;
  flags: number;
}

interface TermCursor {
  x: number;
  y: number;
  style: TermCursorStyle;
  blinking: boolean;
}

export interface TermScreen {
  cols: number;
  rows: number;
  full: boolean;
  fg: number;
  bg: number;
  cursor: TermCursor | null;
  lines: { y: number; cells: TermCell[] }[];
}

/** One run of cells sharing a style: a string when each cell is one narrow UTF-16 unit (index = column), else one entry per cell, "" for the column a wide cell covers. */
export type TermSpan = [fg: number | null, bg: number | null, flags: number, cells: string | string[]];

export interface TermLine {
  y: number;
  spans: TermSpan[];
}

export interface TermFrame {
  cols: number;
  rows: number;
  /** Every row is here: draw from scratch. Otherwise only the rows listed changed. */
  full: boolean;
  fg: number;
  bg: number;
  cursor: TermCursor | null;
  title?: string;
  /** The program asked for mouse reports: clicks, drags and the wheel go to it (termMouse) instead of selecting text or scrolling history. */
  mouse: boolean;
  lines: TermLine[];
}

const simple = (c: TermCell): boolean => c.width === 1 && c.text.length <= 1;

function spans(cells: readonly TermCell[]): TermSpan[] {
  const out: TermSpan[] = [];
  let run: TermCell[] = [];
  const close = (): void => {
    const [head] = run;
    if (!head) return;
    const cells = run.every(simple) ? run.map((c) => c.text || " ").join("") : run.map((c) => (c.width === 0 ? "" : c.text || " "));
    out.push([head.fg, head.bg, head.flags, cells]);
    run = [];
  };
  for (const c of cells) {
    const head = run[0];
    if (c.width !== 0 && head && (head.fg !== c.fg || head.bg !== c.bg || head.flags !== c.flags)) close();
    run.push(c);
  }
  close();
  return out;
}

export function encodeFrame(screen: TermScreen, title?: string, mouse = false): TermFrame {
  return {
    cols: screen.cols,
    rows: screen.rows,
    full: screen.full,
    fg: screen.fg,
    bg: screen.bg,
    cursor: screen.cursor,
    ...(title === undefined ? {} : { title }),
    mouse,
    lines: screen.lines.map((l) => ({ y: l.y, spans: spans(l.cells) })),
  };
}

/** The cells of a span, one per column: "" is the column a wide cell covers. */
export function spanCells(span: TermSpan): string[] {
  const cells = span[3];
  return typeof cells === "string" ? cells.split("") : cells;
}

export function lineText(line: TermLine): string {
  return line.spans
    .flatMap(spanCells)
    .filter((c) => c !== "")
    .join("")
    .trimEnd();
}

export interface TermKey {
  /** W3C KeyboardEvent.code, such as "KeyA", "Enter" or "ArrowUp". */
  code: string;
  /** What the key typed, if it typed text (KeyboardEvent.key for printable keys, or the IME's text). */
  text?: string;
  shift?: boolean;
  ctrl?: boolean;
  alt?: boolean;
  meta?: boolean;
  action?: "press" | "repeat" | "release";
}

export type TermMouseButton = "left" | "right" | "middle" | "wheelUp" | "wheelDown" | "wheelLeft" | "wheelRight";

export interface TermMouse {
  action: "press" | "release" | "motion";
  /** Which button pressed or released; none on a motion with no button held. Wheel turns are presses. */
  button?: TermMouseButton;
  /** Where, in cells from the top left (0-based), fractions allowed. */
  x: number;
  y: number;
  /** A motion while a button is held (a drag). */
  held?: boolean;
  shift?: boolean;
  ctrl?: boolean;
  alt?: boolean;
  meta?: boolean;
}

const BUTTONS: readonly TermMouseButton[] = ["left", "right", "middle", "wheelUp", "wheelDown", "wheelLeft", "wheelRight"];

export function readTermMouse(v: unknown): TermMouse | null {
  if (!v || typeof v !== "object") return null;
  const r = v as Record<string, unknown>;
  if (r.action !== "press" && r.action !== "release" && r.action !== "motion") return null;
  const at = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= TERM_MAX_SIDE;
  if (!at(r.x) || !at(r.y)) return null;
  if (r.button !== undefined && !BUTTONS.includes(r.button as TermMouseButton)) return null;
  if (r.action !== "motion" && r.button === undefined) return null;
  const flag = (k: string): boolean => r[k] === true;
  return {
    action: r.action,
    ...(r.button === undefined ? {} : { button: r.button as TermMouseButton }),
    x: r.x,
    y: r.y,
    held: flag("held"),
    shift: flag("shift"),
    ctrl: flag("ctrl"),
    alt: flag("alt"),
    meta: flag("meta"),
  };
}

const KEY_CODE = /^[A-Za-z0-9]{1,24}$/;

/** The code of text that arrives with no key of its own: an IME's commit. */
export const IME_CODE = "Unidentified";

export function readTermKey(v: unknown): TermKey | null {
  if (!v || typeof v !== "object") return null;
  const r = v as Record<string, unknown>;
  if (typeof r.code !== "string" || !KEY_CODE.test(r.code)) return null;
  if (r.text !== undefined && (typeof r.text !== "string" || r.text.length > 64)) return null;
  const action = r.action === "repeat" || r.action === "release" ? r.action : "press";
  const flag = (k: string): boolean => r[k] === true;
  return {
    code: r.code,
    ...(typeof r.text === "string" && r.text ? { text: r.text } : {}),
    shift: flag("shift"),
    ctrl: flag("ctrl"),
    alt: flag("alt"),
    meta: flag("meta"),
    action,
  };
}

export const TERM_MAX_SIDE = 1_000;

export function termSide(n: unknown): number {
  return typeof n === "number" && Number.isInteger(n) && n > 0 && n <= TERM_MAX_SIDE ? n : 0;
}
