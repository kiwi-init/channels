import { ptr, toArrayBuffer, type Pointer } from "bun:ffi";
import { TERM_FLAG, type TermMouse } from "@kiwi/core/term-frame.ts";
import {
  CELL_DATA,
  DEC_MODE,
  DIRTY,
  FORMAT,
  FORMATTER_OPT,
  ghostty,
  KEY_ACTION,
  KEY_ENCODER_OPT,
  MODS,
  MOUSE_ACTION,
  MOUSE_BUTTON,
  MOUSE_ENCODER_OPT,
  NO_VALUE,
  OK,
  OUT_OF_SPACE,
  RAW_CELL,
  RENDER_DATA,
  ROW_DATA,
  SCROLL,
  TERMINAL_DATA,
  TERMINAL_OPT,
  WIDE,
  type Ghostty,
} from "./ffi.ts";
import { ghosttyKey, unshiftedCodepoint } from "./keys.ts";
import { findVtLibrary } from "../own-tools.ts";

type CursorStyle = "bar" | "block" | "underline" | "hollow";

interface Cell {
  text: string;
  width: 0 | 1 | 2;
  fg: number | null;
  bg: number | null;
  flags: number;
}

interface FrameRow {
  y: number;
  cells: Cell[];
}

interface Cursor {
  x: number;
  y: number;
  style: CursorStyle;
  blinking: boolean;
}

export interface Look {
  fg: number;
  bg: number;
  rows: Cell[][];
}

export interface Frame {
  cols: number;
  rows: number;
  full: boolean;
  fg: number;
  bg: number;
  cursor: Cursor | null;
  lines: FrameRow[];
}

interface KeyPress {
  code: string;
  text?: string;
  shift?: boolean;
  ctrl?: boolean;
  alt?: boolean;
  meta?: boolean;
  action?: "press" | "repeat" | "release";
}

interface Scrollbar {
  total: number;
  offset: number;
  len: number;
}

export interface Vt {
  readonly cols: number;
  readonly rows: number;
  write(data: Uint8Array | string): void;
  resize(cols: number, rows: number): void;
  frame(): Frame | null;
  fullFrame(): Frame;
  text(): string;
  /** The visible screen as text, one line per row (trailing blanks trimmed). Unlike frame(), it never takes the rows a panel is owed. */
  screen(): string;
  /** The visible rows as cells, with the default colours. Like screen(), it never takes the rows a panel is owed. */
  look(): Look;
  cursorAt(): { x: number; y: number; visible: boolean };
  styled(): string;
  title(): string;
  scrollbar(): Scrollbar;
  scroll(by: number | "top" | "bottom"): void;
  key(press: KeyPress): Uint8Array;
  paste(text: string): Uint8Array;
  /** The bytes a mouse event sends the program, as its modes ask (none when it didn't ask for mouse reports). */
  mouse(event: TermMouse): Uint8Array;
  mouseTracking(): boolean;
  /** The colours a cell with none of its own takes: the person's theme, so frames carry what the panel draws. */
  colors(c: { fg: [number, number, number]; bg: [number, number, number]; cursor: [number, number, number] }): void;
  close(): void;
}

export const FLAG = TERM_FLAG;

const STYLES: readonly CursorStyle[] = ["bar", "block", "underline", "hollow"];
const MAX_DIM = 0xffff;
const CELL_PX = { w: 8, h: 16 };
const KEY_BUF = 128;
const TEXT_BUF = 256;
const PASTE_FRAME = 16;
const MOUSE_SIZE_BYTES = 40;

interface VtOptions {
  scrollback?: number;
  library?: string;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

function handle(): BigUint64Array {
  return new BigUint64Array(1);
}

function at(h: BigUint64Array): Pointer {
  return Number(h[0]) as Pointer;
}

function must(result: number, what: string): void {
  if (result !== OK) throw new Error(`libghostty-vt: ${what} failed (${result})`);
}

function dim(n: number, what: string): number {
  if (!Number.isInteger(n) || n < 1 || n > MAX_DIM) throw new RangeError(`${what} must be a whole number from 1 to ${MAX_DIM}, not ${n}`);
  return n;
}

function rgb(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! << 16) | (bytes[offset + 1]! << 8) | bytes[offset + 2]!;
}

function vtLibrary(options: VtOptions = {}): string | null {
  return options.library ?? findVtLibrary()?.path ?? null;
}

export function openVt(cols: number, rows: number, options: VtOptions = {}): Vt {
  const path = vtLibrary(options);
  if (!path) throw new Error("libkiwi-vt isn't installed: run `bun scripts/build-ghostty-vt.ts`, or set KIWI_GHOSTTY_VT");
  const g: Ghostty = ghostty(path);
  const size = { cols: dim(cols, "cols"), rows: dim(rows, "rows") };

  const term = handle();
  must(g.ghostty_terminal_new(null, ptr(term), size.cols, size.rows), "terminal_new");
  const T = at(term);
  const owned: Array<() => void> = [() => g.ghostty_terminal_free(T)];
  const make = (create: (out: Pointer) => number, free: (p: Pointer) => void, what: string): BigUint64Array => {
    const h = handle();
    try {
      must(create(ptr(h)), what);
    } catch (err) {
      for (const f of owned.reverse()) f();
      throw err;
    }
    const p = at(h);
    owned.push(() => free(p));
    return h;
  };
  const R = at(
    make(
      (o) => g.ghostty_render_state_new(null, o),
      (p) => g.ghostty_render_state_free(p),
      "render_state_new",
    ),
  );
  const rowIt = make(
    (o) => g.ghostty_render_state_row_iterator_new(null, o),
    (p) => g.ghostty_render_state_row_iterator_free(p),
    "row_iterator_new",
  );
  const IT = at(rowIt);
  const rowCells = make(
    (o) => g.ghostty_render_state_row_cells_new(null, o),
    (p) => g.ghostty_render_state_row_cells_free(p),
    "row_cells_new",
  );
  const CELLS = at(rowCells);
  const seen = {
    R: at(
      make(
        (o) => g.ghostty_render_state_new(null, o),
        (p) => g.ghostty_render_state_free(p),
        "render_state_new",
      ),
    ),
    rowIt: make(
      (o) => g.ghostty_render_state_row_iterator_new(null, o),
      (p) => g.ghostty_render_state_row_iterator_free(p),
      "row_iterator_new",
    ),
    rowCells: make(
      (o) => g.ghostty_render_state_row_cells_new(null, o),
      (p) => g.ghostty_render_state_row_cells_free(p),
      "row_cells_new",
    ),
  };
  const ENCODER = at(
    make(
      (o) => g.ghostty_key_encoder_new(null, o),
      (p) => g.ghostty_key_encoder_free(p),
      "key_encoder_new",
    ),
  );
  const EVENT = at(
    make(
      (o) => g.ghostty_key_event_new(null, o),
      (p) => g.ghostty_key_event_free(p),
      "key_event_new",
    ),
  );

  const MOUSE_ENCODER = at(
    make(
      (o) => g.ghostty_mouse_encoder_new(null, o),
      (p) => g.ghostty_mouse_encoder_free(p),
      "mouse_encoder_new",
    ),
  );
  const MOUSE_EVENT = at(
    make(
      (o) => g.ghostty_mouse_event_new(null, o),
      (p) => g.ghostty_mouse_event_free(p),
      "mouse_event_new",
    ),
  );

  const lines = new BigUint64Array([BigInt(options.scrollback ?? 10_000)]);
  must(g.ghostty_terminal_set(T, TERMINAL_OPT.scrollbackMaxLines, ptr(lines)), "set scrollback");

  const u8 = new Uint8Array(1);
  const i32 = new Int32Array(1);
  const raw = new BigUint64Array(1);
  const color = new Uint8Array(4);
  const style = new Uint8Array(16);
  const text = new Uint8Array(TEXT_BUF);
  const textBuf = new BigUint64Array([0n, BigInt(TEXT_BUF), 0n]);
  const cursor = new Uint8Array(24);
  new DataView(cursor.buffer).setBigUint64(0, 24n, true);
  const colors = new Uint8Array(792);
  new DataView(colors.buffer).setBigUint64(0, 792n, true);
  const keyOut = new Uint8Array(KEY_BUF);
  const written = new BigUint64Array(1);
  const optionAsAlt = new Int32Array([1]);
  const str = new BigUint64Array(2);
  const bar = new BigUint64Array(3);
  const modeCfg = new Uint8Array(4);
  const mouseSize = new Uint8Array(MOUSE_SIZE_BYTES);
  new DataView(mouseSize.buffer).setBigUint64(0, BigInt(MOUSE_SIZE_BYTES), true);
  const flag = new Uint8Array(1);
  flag[0] = 1;
  must(g.ghostty_mouse_encoder_set(MOUSE_ENCODER, MOUSE_ENCODER_OPT.trackLastCell, ptr(flag)), "mouse track last cell");
  let closed = false;
  let first = true;

  const alive = () => {
    if (closed) throw new Error("this Vt is closed");
  };

  const cellText = (cells: Pointer = CELLS): string => {
    textBuf[0] = BigInt(ptr(text));
    textBuf[2] = 0n;
    const r = g.ghostty_render_state_row_cells_get(cells, CELL_DATA.utf8, ptr(textBuf));
    if (r === OUT_OF_SPACE) return "�";
    must(r, "cell text");
    return dec.decode(text.subarray(0, Number(textBuf[2])));
  };

  const cellColor = (key: number, cells: Pointer = CELLS): number | null => {
    const r = g.ghostty_render_state_row_cells_get(cells, key, ptr(color));
    if (r === NO_VALUE) return null;
    must(r, "cell color");
    return rgb(color, 0);
  };

  const readRow = (y: number, it: Pointer = IT, cellsH: BigUint64Array = rowCells): FrameRow => {
    const cellsP = at(cellsH);
    must(g.ghostty_render_state_row_get(it, ROW_DATA.cells, ptr(cellsH)), "row cells");
    const cells: Cell[] = [];
    while (g.ghostty_render_state_row_cells_next(cellsP)) {
      must(g.ghostty_render_state_row_cells_get(cellsP, CELL_DATA.raw, ptr(raw)), "raw cell");
      must(g.ghostty_cell_get(raw[0]!, RAW_CELL.wide, ptr(i32)), "cell width");
      const wide = i32[0];
      if (wide === WIDE.spacerTail || wide === WIDE.spacerHead) {
        cells.push({ text: "", width: 0, fg: null, bg: null, flags: 0 });
        continue;
      }
      must(g.ghostty_render_state_row_cells_get(cellsP, CELL_DATA.hasStyling, ptr(u8)), "cell styling");
      const styled = u8[0] !== 0;
      let flags = 0;
      if (styled) {
        must(g.ghostty_render_state_row_cells_get(cellsP, CELL_DATA.style, ptr(style)), "cell style");
        flags = style[12]! | (style[13]! << 8);
      }
      cells.push({
        text: cellText(cellsP),
        width: wide === WIDE.wide ? 2 : 1,
        fg: styled ? cellColor(CELL_DATA.fg, cellsP) : null,
        bg: cellColor(CELL_DATA.bg, cellsP),
        flags,
      });
    }
    return { y, cells };
  };

  const read = (all: boolean): Frame | null => {
    alive();
    must(g.ghostty_render_state_update(R, T), "render_state_update");
    must(g.ghostty_render_state_get(R, RENDER_DATA.dirty, ptr(i32)), "dirty");
    const full = all || first || i32[0] === DIRTY.full;
    if (!full && i32[0] === DIRTY.none) return null;
    must(g.ghostty_render_state_get(R, RENDER_DATA.colors, ptr(colors)), "colors");
    must(g.ghostty_render_state_get(R, RENDER_DATA.cursor, ptr(cursor)), "cursor");
    must(g.ghostty_render_state_get(R, RENDER_DATA.rowIterator, ptr(rowIt)), "row iterator");
    const out: FrameRow[] = [];
    for (let y = 0; g.ghostty_render_state_row_iterator_next(IT); y++) {
      if (!full) {
        must(g.ghostty_render_state_row_get(IT, ROW_DATA.dirty, ptr(u8)), "row dirty");
        if (u8[0] === 0) continue;
      }
      out.push(readRow(y));
    }
    must(g.ghostty_render_state_clean(R), "render_state_clean");
    first = false;
    const view = new DataView(cursor.buffer);
    const shown = cursor[8] !== 0 && cursor[15] !== 0;
    return {
      cols: size.cols,
      rows: size.rows,
      full,
      fg: rgb(colors, 11),
      bg: rgb(colors, 8),
      cursor: shown ? { x: view.getUint16(10, true), y: view.getUint16(12, true), style: STYLES[view.getInt32(20, true)] ?? "block", blinking: cursor[16] !== 0 } : null,
      lines: out,
    };
  };

  const look = (): Look => {
    alive();
    const it = at(seen.rowIt);
    must(g.ghostty_render_state_update(seen.R, T), "render_state_update");
    must(g.ghostty_render_state_get(seen.R, RENDER_DATA.colors, ptr(colors)), "colors");
    must(g.ghostty_render_state_get(seen.R, RENDER_DATA.rowIterator, ptr(seen.rowIt)), "row iterator");
    const rows: FrameRow[] = [];
    for (let y = 0; g.ghostty_render_state_row_iterator_next(it); y++) rows.push(readRow(y, it, seen.rowCells));
    must(g.ghostty_render_state_clean(seen.R), "render_state_clean");
    return { fg: rgb(colors, 11), bg: rgb(colors, 8), rows: rows.map((r) => r.cells) };
  };

  const format = (emit: number): string => {
    alive();
    const fmt = handle();
    must(g.ghostty_formatter_terminal_new(null, ptr(fmt), T), "formatter_new");
    const F = at(fmt);
    try {
      const mode = new Int32Array([emit]);
      must(g.ghostty_formatter_set(F, FORMATTER_OPT.emit, ptr(mode)), "formatter emit");
      const out = new BigUint64Array(2);
      must(g.ghostty_formatter_format_alloc(F, null, ptr(out, 0), ptr(out, 8)), "format");
      const len = Number(out[1]);
      if (!len) return "";
      const p = Number(out[0]) as Pointer;
      const s = dec.decode(new Uint8Array(toArrayBuffer(p, 0, len)).slice());
      g.ghostty_free(null, p, len);
      return s;
    } finally {
      g.ghostty_formatter_free(F);
    }
  };

  return {
    get cols() {
      return size.cols;
    },
    get rows() {
      return size.rows;
    },
    write(data) {
      alive();
      const bytes = typeof data === "string" ? enc.encode(data) : data;
      if (bytes.length) g.ghostty_terminal_vt_write(T, ptr(bytes), bytes.length);
    },
    resize(c, r) {
      alive();
      must(g.ghostty_terminal_resize(T, dim(c, "cols"), dim(r, "rows"), CELL_PX.w, CELL_PX.h), "resize");
      size.cols = c;
      size.rows = r;
    },
    frame: () => read(false),
    fullFrame: () => read(true)!,
    text: () => format(FORMAT.plain),
    screen: () =>
      look()
        .rows.map((cells) =>
          cells
            .map((c) => (c.width === 0 ? "" : c.text || " "))
            .join("")
            .trimEnd(),
        )
        .join("\n")
        .trimEnd(),
    look,
    cursorAt() {
      alive();
      const u16 = new Uint16Array(1);
      must(g.ghostty_terminal_get(T, TERMINAL_DATA.cursorX, ptr(u16)), "cursor x");
      const x = u16[0]!;
      must(g.ghostty_terminal_get(T, TERMINAL_DATA.cursorY, ptr(u16)), "cursor y");
      must(g.ghostty_terminal_get(T, TERMINAL_DATA.cursorVisible, ptr(u8)), "cursor visible");
      return { x, y: u16[0]!, visible: u8[0] !== 0 };
    },
    styled: () => format(FORMAT.vt),
    title() {
      alive();
      const r = g.ghostty_terminal_get(T, TERMINAL_DATA.title, ptr(str));
      if (r === NO_VALUE || !str[1]) return "";
      must(r, "title");
      return dec.decode(new Uint8Array(toArrayBuffer(Number(str[0]) as Pointer, 0, Number(str[1]))).slice());
    },
    scrollbar() {
      alive();
      must(g.ghostty_terminal_get(T, TERMINAL_DATA.scrollbar, ptr(bar)), "scrollbar");
      return { total: Number(bar[0]), offset: Number(bar[1]), len: Number(bar[2]) };
    },
    scroll(by) {
      alive();
      const r = by === "top" ? g.kiwi_vt_scroll(T, SCROLL.top, 0) : by === "bottom" ? g.kiwi_vt_scroll(T, SCROLL.bottom, 0) : g.kiwi_vt_scroll(T, SCROLL.delta, Math.trunc(by));
      must(r, "scroll");
    },
    key(press) {
      alive();
      must(g.ghostty_key_encoder_set_from_terminal(ENCODER, T), "encoder modes");
      must(g.ghostty_key_encoder_set(ENCODER, KEY_ENCODER_OPT.macosOptionAsAlt, ptr(optionAsAlt)), "option as alt");
      const mods = (press.shift ? MODS.shift : 0) | (press.ctrl ? MODS.ctrl : 0) | (press.alt ? MODS.alt : 0) | (press.meta ? MODS.super : 0);
      must(g.ghostty_key_event_set_action(EVENT, KEY_ACTION[press.action ?? "press"]), "key action");
      must(g.ghostty_key_event_set_key(EVENT, ghosttyKey(press.code)), "key");
      must(g.ghostty_key_event_set_mods(EVENT, mods), "key mods");
      must(g.ghostty_key_event_set_consumed_mods(EVENT, press.text && press.shift ? MODS.shift : 0), "consumed mods");
      must(g.ghostty_key_event_set_unshifted_codepoint(EVENT, unshiftedCodepoint(press.code)), "unshifted codepoint");
      const typed = enc.encode(press.text ?? "");
      must(g.kiwi_vt_key_text(EVENT, typed.length ? ptr(typed) : null, typed.length), "key text");
      written[0] = 0n;
      must(g.ghostty_key_encoder_encode(ENCODER, EVENT, ptr(keyOut), KEY_BUF, ptr(written)), "key encode");
      return keyOut.slice(0, Number(written[0]));
    },
    paste(pasted) {
      alive();
      const data = enc.encode(pasted);
      if (!data.length) return new Uint8Array(0);
      new DataView(modeCfg.buffer).setUint16(0, DEC_MODE.bracketedPaste, true);
      modeCfg[2] = 0;
      must(g.ghostty_terminal_get(T, TERMINAL_DATA.mode, ptr(modeCfg)), "bracketed paste mode");
      const out = new Uint8Array(data.length + PASTE_FRAME);
      const n = new BigUint64Array(1);
      must(g.ghostty_paste_encode(ptr(data), data.length, modeCfg[2] !== 0, ptr(out), out.length, ptr(n)), "paste encode");
      return out.slice(0, Number(n[0]));
    },
    mouse(m) {
      alive();
      must(g.ghostty_mouse_encoder_set_from_terminal(MOUSE_ENCODER, T), "mouse modes");
      const dims = new DataView(mouseSize.buffer);
      dims.setUint32(8, size.cols * CELL_PX.w, true);
      dims.setUint32(12, size.rows * CELL_PX.h, true);
      dims.setUint32(16, CELL_PX.w, true);
      dims.setUint32(20, CELL_PX.h, true);
      must(g.ghostty_mouse_encoder_set(MOUSE_ENCODER, MOUSE_ENCODER_OPT.size, ptr(mouseSize)), "mouse size");
      flag[0] = m.held ? 1 : 0;
      must(g.ghostty_mouse_encoder_set(MOUSE_ENCODER, MOUSE_ENCODER_OPT.anyButtonPressed, ptr(flag)), "mouse held");
      must(g.ghostty_mouse_event_set_action(MOUSE_EVENT, MOUSE_ACTION[m.action]), "mouse action");
      must(m.button ? g.ghostty_mouse_event_set_button(MOUSE_EVENT, MOUSE_BUTTON[m.button]) : g.ghostty_mouse_event_clear_button(MOUSE_EVENT), "mouse button");
      must(g.ghostty_mouse_event_set_mods(MOUSE_EVENT, (m.shift ? MODS.shift : 0) | (m.ctrl ? MODS.ctrl : 0) | (m.alt ? MODS.alt : 0) | (m.meta ? MODS.super : 0)), "mouse mods");
      const cell = (n: number, most: number): number => Math.min(Math.max(n, 0), most - 0.001);
      must(g.kiwi_vt_mouse_position(MOUSE_EVENT, cell(m.x, size.cols) * CELL_PX.w, cell(m.y, size.rows) * CELL_PX.h), "mouse position");
      written[0] = 0n;
      must(g.ghostty_mouse_encoder_encode(MOUSE_ENCODER, MOUSE_EVENT, ptr(keyOut), KEY_BUF, ptr(written)), "mouse encode");
      return keyOut.slice(0, Number(written[0]));
    },
    colors(c) {
      alive();
      for (const [opt, rgb] of [
        [TERMINAL_OPT.colorForeground, c.fg],
        [TERMINAL_OPT.colorBackground, c.bg],
        [TERMINAL_OPT.colorCursor, c.cursor],
      ] as const)
        must(g.ghostty_terminal_set(T, opt, ptr(new Uint8Array(rgb))), "default colour");
    },
    mouseTracking() {
      alive();
      must(g.ghostty_terminal_get(T, TERMINAL_DATA.mouseTracking, ptr(u8)), "mouse tracking");
      return u8[0] !== 0;
    },
    close() {
      if (closed) return;
      closed = true;
      for (const f of owned.reverse()) f();
    },
  };
}
