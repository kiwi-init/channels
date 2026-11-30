import { spanCells, type TermFrame, type TermSpan } from "@kiwi/core/term-frame.ts"

export interface TermCellStyle {
  fg: number | null
  bg: number | null
  flags: number
}

interface TermRow {
  /** One entry per column: the text drawn there, "" for the column a wide cell covers. */
  cells: string[]
  /** The style of each column. */
  styles: TermCellStyle[]
}

export interface TermState {
  cols: number
  rows: number
  cursor: TermFrame["cursor"]
  title: string
  mouse: boolean
  lines: TermRow[]
}

const PLAIN: TermCellStyle = { fg: null, bg: null, flags: 0 }

const blank = (cols: number): TermRow => ({ cells: Array<string>(cols).fill(" "), styles: Array<TermCellStyle>(cols).fill(PLAIN) })

function row(spans: readonly TermSpan[], cols: number): TermRow {
  const out = blank(cols)
  let x = 0
  for (const span of spans) {
    const style: TermCellStyle = { fg: span[0], bg: span[1], flags: span[2] }
    for (const text of spanCells(span)) {
      if (x >= cols) break
      out.cells[x] = text
      out.styles[x] = style
      x++
    }
  }
  return out
}

export function emptyState(): TermState {
  return { cols: 0, rows: 0, cursor: null, title: "", mouse: false, lines: [] }
}

/** The screen after a frame, and the rows it changed (every row when the frame is full or the size moved). */
export function applyFrame(state: TermState, frame: TermFrame): { state: TermState; changed: Set<number> | "all" } {
  const resized = frame.cols !== state.cols || frame.rows !== state.rows
  const all = frame.full || resized
  const lines = all ? Array.from({ length: frame.rows }, () => blank(frame.cols)) : state.lines.slice()
  const changed = new Set<number>()
  for (const l of frame.lines) {
    if (l.y < 0 || l.y >= frame.rows) continue
    lines[l.y] = row(l.spans, frame.cols)
    changed.add(l.y)
  }
  const was = state.cursor
  if (!all && was && was.y < frame.rows) changed.add(was.y)
  if (frame.cursor) changed.add(frame.cursor.y)
  return {
    state: { cols: frame.cols, rows: frame.rows, cursor: frame.cursor, title: frame.title ?? state.title, mouse: frame.mouse, lines },
    changed: all ? "all" : changed,
  }
}

/** The text between two cells, in reading order, a line per row with trailing blanks dropped. */
export function textBetween(state: TermState, from: { x: number; y: number }, to: { x: number; y: number }): string {
  const [a, b] = from.y < to.y || (from.y === to.y && from.x <= to.x) ? [from, to] : [to, from]
  const out: string[] = []
  for (let y = a.y; y <= b.y; y++) {
    const cells = state.lines[y]?.cells ?? []
    const start = y === a.y ? a.x : 0
    const end = y === b.y ? b.x + 1 : cells.length
    out.push(cells.slice(start, end).join("").trimEnd())
  }
  return out.join("\n")
}
