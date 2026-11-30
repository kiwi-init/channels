import { dlopen, FFIType } from "bun:ffi";
import { KIWI_VT_ABI } from "@kiwi/core/node/own-tools.ts";

const { ptr, u16, i32, i64, u32, u64, f32, bool, void: none } = FFIType;

const symbols = {
  kiwi_vt_abi: { args: [], returns: u32 },
  kiwi_vt_scroll: { args: [ptr, i32, i64], returns: i32 },
  kiwi_vt_key_text: { args: [ptr, ptr, u64], returns: i32 },
  ghostty_free: { args: [ptr, ptr, u64], returns: none },
  ghostty_terminal_new: { args: [ptr, ptr, u16, u16], returns: i32 },
  ghostty_terminal_free: { args: [ptr], returns: none },
  ghostty_terminal_resize: { args: [ptr, u16, u16, u32, u32], returns: i32 },
  ghostty_terminal_set: { args: [ptr, i32, ptr], returns: i32 },
  ghostty_terminal_get: { args: [ptr, i32, ptr], returns: i32 },
  ghostty_terminal_vt_write: { args: [ptr, ptr, u64], returns: none },
  ghostty_render_state_new: { args: [ptr, ptr], returns: i32 },
  ghostty_render_state_free: { args: [ptr], returns: none },
  ghostty_render_state_update: { args: [ptr, ptr], returns: i32 },
  ghostty_render_state_get: { args: [ptr, i32, ptr], returns: i32 },
  ghostty_render_state_clean: { args: [ptr], returns: i32 },
  ghostty_render_state_row_iterator_new: { args: [ptr, ptr], returns: i32 },
  ghostty_render_state_row_iterator_free: { args: [ptr], returns: none },
  ghostty_render_state_row_iterator_next: { args: [ptr], returns: bool },
  ghostty_render_state_row_get: { args: [ptr, i32, ptr], returns: i32 },
  ghostty_render_state_row_cells_new: { args: [ptr, ptr], returns: i32 },
  ghostty_render_state_row_cells_free: { args: [ptr], returns: none },
  ghostty_render_state_row_cells_next: { args: [ptr], returns: bool },
  ghostty_render_state_row_cells_get: { args: [ptr, i32, ptr], returns: i32 },
  ghostty_cell_get: { args: [u64, i32, ptr], returns: i32 },
  ghostty_formatter_terminal_new: { args: [ptr, ptr, ptr], returns: i32 },
  ghostty_formatter_set: { args: [ptr, i32, ptr], returns: i32 },
  ghostty_formatter_format_alloc: { args: [ptr, ptr, ptr, ptr], returns: i32 },
  ghostty_formatter_free: { args: [ptr], returns: none },
  ghostty_key_encoder_new: { args: [ptr, ptr], returns: i32 },
  ghostty_key_encoder_free: { args: [ptr], returns: none },
  ghostty_key_encoder_set: { args: [ptr, i32, ptr], returns: i32 },
  ghostty_key_encoder_set_from_terminal: { args: [ptr, ptr], returns: i32 },
  ghostty_key_encoder_encode: { args: [ptr, ptr, ptr, u64, ptr], returns: i32 },
  ghostty_key_event_new: { args: [ptr, ptr], returns: i32 },
  ghostty_key_event_free: { args: [ptr], returns: none },
  ghostty_key_event_set_action: { args: [ptr, i32], returns: i32 },
  ghostty_key_event_set_key: { args: [ptr, i32], returns: i32 },
  ghostty_key_event_set_mods: { args: [ptr, u16], returns: i32 },
  ghostty_key_event_set_consumed_mods: { args: [ptr, u16], returns: i32 },
  ghostty_key_event_set_unshifted_codepoint: { args: [ptr, u32], returns: i32 },
  ghostty_paste_encode: { args: [ptr, u64, bool, ptr, u64, ptr], returns: i32 },
  kiwi_vt_mouse_position: { args: [ptr, f32, f32], returns: i32 },
  ghostty_mouse_event_new: { args: [ptr, ptr], returns: i32 },
  ghostty_mouse_event_free: { args: [ptr], returns: none },
  ghostty_mouse_event_set_action: { args: [ptr, i32], returns: i32 },
  ghostty_mouse_event_set_button: { args: [ptr, i32], returns: i32 },
  ghostty_mouse_event_clear_button: { args: [ptr], returns: i32 },
  ghostty_mouse_event_set_mods: { args: [ptr, u16], returns: i32 },
  ghostty_mouse_encoder_new: { args: [ptr, ptr], returns: i32 },
  ghostty_mouse_encoder_free: { args: [ptr], returns: none },
  ghostty_mouse_encoder_set: { args: [ptr, i32, ptr], returns: i32 },
  ghostty_mouse_encoder_set_from_terminal: { args: [ptr, ptr], returns: i32 },
  ghostty_mouse_encoder_encode: { args: [ptr, ptr, ptr, u64, ptr], returns: i32 },
} as const;

export type Ghostty = ReturnType<typeof dlopen<typeof symbols>>["symbols"];

const opened = new Map<string, Ghostty>();

export function ghostty(path: string): Ghostty {
  const had = opened.get(path);
  if (had) return had;
  const lib = dlopen(path, symbols).symbols;
  if (lib.kiwi_vt_abi() !== KIWI_VT_ABI) throw new Error(`${path} isn't a kiwi-vt library this kiwi understands`);
  opened.set(path, lib);
  return lib;
}

export const OK = 0;
export const NO_VALUE = -4;
export const OUT_OF_SPACE = -3;

export const TERMINAL_OPT = { colorForeground: 12, colorBackground: 13, colorCursor: 14, scrollbackMaxLines: 29 } as const;
export const TERMINAL_DATA = { cols: 1, rows: 2, cursorX: 3, cursorY: 4, cursorVisible: 7, scrollbar: 9, mouseTracking: 11, title: 12, mode: 37 } as const;
export const DEC_MODE = { bracketedPaste: 2004 } as const;
export const MOUSE_ACTION = { press: 0, release: 1, motion: 2 } as const;
export const MOUSE_BUTTON = { left: 1, right: 2, middle: 3, wheelUp: 4, wheelDown: 5, wheelLeft: 6, wheelRight: 7 } as const;
export const MOUSE_ENCODER_OPT = { size: 3, anyButtonPressed: 4, trackLastCell: 5 } as const;
export const RENDER_DATA = { cols: 1, rows: 2, dirty: 3, rowIterator: 4, colors: 19, cursor: 18 } as const;
export const ROW_DATA = { dirty: 1, cells: 3 } as const;
export const CELL_DATA = { raw: 1, style: 2, utf8: 9, bg: 5, fg: 6, hasStyling: 8 } as const;
export const RAW_CELL = { wide: 3 } as const;
export const WIDE = { narrow: 0, wide: 1, spacerTail: 2, spacerHead: 3 } as const;
export const DIRTY = { none: 0, partial: 1, full: 2 } as const;
export const FORMAT = { plain: 0, vt: 1 } as const;
export const FORMATTER_OPT = { emit: 1, unwrap: 2, trim: 3 } as const;
export const SCROLL = { top: 0, bottom: 1, delta: 2 } as const;
export const KEY_ENCODER_OPT = { macosOptionAsAlt: 7 } as const;
export const KEY_ACTION = { release: 0, press: 1, repeat: 2 } as const;
export const MODS = { shift: 1, ctrl: 2, alt: 4, super: 8 } as const;
