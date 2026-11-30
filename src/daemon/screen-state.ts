import { TERM_FLAG } from "@kiwi/core/term-frame.ts";
import type { WakeHarness } from "@kiwi/core/wake.ts";
import type { Look } from "../vt/vt.ts";

type Cell = Look["rows"][number][number];

const MUTED = 0.6;
const RULE = /^─{3,}$/;
const CLAUDE_PROMPT = "❯";
const OPENCODE_BAR = "┃";
const OPENCODE_FOOT = /^╹▀{3,}/;

const text = (cells: readonly Cell[]): string =>
  cells
    .map((c) => (c.width === 0 ? "" : c.text || " "))
    .join("")
    .trim();

const lum = (rgb: number): number => (0.299 * ((rgb >> 16) & 0xff) + 0.587 * ((rgb >> 8) & 0xff) + 0.114 * (rgb & 0xff)) / 255;

function muted(c: Cell, look: Look): boolean {
  if (c.flags & (TERM_FLAG.faint | TERM_FLAG.invisible)) return true;
  const full = Math.abs(lum(look.fg) - lum(look.bg));
  return Math.abs(lum(c.fg ?? look.fg) - lum(c.bg ?? look.bg)) < MUTED * full;
}

const written = (cells: readonly Cell[], look: Look): boolean => cells.some((c) => c.width !== 0 && c.text.trim() !== "" && !muted(c, look));

function claudeInput(look: Look): boolean | null {
  const rows = look.rows;
  const below = rows.findLastIndex((r) => RULE.test(text(r)));
  const above = rows.findLastIndex((r, y) => y < below && RULE.test(text(r)));
  if (above < 0) return null;
  const input = rows.slice(above + 1, below);
  const first = input[0];
  const at = first?.findIndex((c) => c.text === CLAUDE_PROMPT) ?? -1;
  if (!first || at < 0) return null;
  return written(first.slice(at + 1), look) || input.slice(1).some((r) => written(r, look));
}

function opencodeInput(look: Look): boolean | null {
  const rows = look.rows;
  const foot = rows.findLastIndex((r) => OPENCODE_FOOT.test(text(r)));
  if (foot < 1) return null;
  const x = rows[foot]!.findIndex((c) => c.text === "╹");
  const edge = rows[foot]![x];
  if (!edge) return null;
  const box: (readonly Cell[])[] = [];
  for (let y = foot - 1; y >= 0; y--) {
    const bar = rows[y]![x];
    if (bar?.text !== OPENCODE_BAR || bar.fg !== edge.fg || bar.bg !== edge.bg) break;
    box.unshift(rows[y]!.slice(x + 1));
  }
  if (box.length < 2) return null;
  return box.slice(0, -1).some((r) => written(r, look));
}

/** Whether someone has typed into the harness's input box, told apart from its placeholder by the cells' style (faint, or low contrast); null when the screen isn't one Kiwi knows how to read. */
export function typedInput(look: Look, harness?: WakeHarness): boolean | null {
  if (harness === "claude") return claudeInput(look);
  if (harness === "opencode") return opencodeInput(look);
  return null;
}
