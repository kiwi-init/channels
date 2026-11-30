import { TERM_FLAG } from "@kiwi/core/term-frame.ts"
import type { TermCellStyle, TermState } from "./model.ts"

export interface TermLook {
  /** The page's colour and the ink: a cell with no colour of its own takes these, so the panel follows the theme. */
  bg: string
  ink: string
  cursorInk: string
  selection: string
  font: string
  bold: string
  size: number
}

export interface Metrics {
  /** One cell, in CSS pixels, snapped to device pixels so columns never drift. */
  w: number
  h: number
  baseline: number
  dpr: number
}

export interface Selected {
  from: { x: number; y: number }
  to: { x: number; y: number }
}

const LINE = 1.3
const ITALIC = "italic"
const FAINT = 0.55
const UNDERLINE_SHIFT = 8
const UNDERLINE_MASK = 0x7
const UNDER = { single: 1, double: 2, curly: 3, dotted: 4, dashed: 5 } as const

const hex = (rgb: number): string => `#${rgb.toString(16).padStart(6, "0")}`

export function measure(ctx: CanvasRenderingContext2D, look: TermLook, dpr: number): Metrics {
  ctx.font = look.font
  const m = ctx.measureText("MMMMMMMMMM")
  const snap = (n: number): number => Math.max(1, Math.round(n * dpr)) / dpr
  const w = snap(m.width / 10)
  const h = snap(look.size * LINE)
  const ascent = m.fontBoundingBoxAscent || look.size * 0.8
  const descent = m.fontBoundingBoxDescent || look.size * 0.2
  return { w, h, baseline: Math.round(((h - ascent - descent) / 2 + ascent) * dpr) / dpr, dpr }
}

function inSelection(sel: Selected | null, x: number, y: number): boolean {
  if (!sel) return false
  const [a, b] = sel.from.y < sel.to.y || (sel.from.y === sel.to.y && sel.from.x <= sel.to.x) ? [sel.from, sel.to] : [sel.to, sel.from]
  if (y < a.y || y > b.y) return false
  if (y === a.y && x < a.x) return false
  return !(y === b.y && x > b.x)
}

function colours(style: TermCellStyle, look: TermLook): { fg: string; bg: string | null } {
  const fg = style.fg === null ? look.ink : hex(style.fg)
  const bg = style.bg === null ? null : hex(style.bg)
  if (!(style.flags & TERM_FLAG.inverse)) return { fg, bg }
  return { fg: bg ?? look.bg, bg: fg }
}

function decorate(ctx: CanvasRenderingContext2D, flags: number, x: number, top: number, width: number, m: Metrics): void {
  const px = 1 / m.dpr
  const under = (flags >> UNDERLINE_SHIFT) & UNDERLINE_MASK
  const line = (y: number, dash: number[] = []): void => {
    ctx.setLineDash(dash)
    ctx.beginPath()
    ctx.moveTo(x, y)
    ctx.lineTo(x + width, y)
    ctx.stroke()
  }
  ctx.lineWidth = Math.max(px, 1)
  const at = top + m.baseline + 2 * px + 0.5
  if (under === UNDER.single) line(at)
  if (under === UNDER.double) {
    line(at)
    line(at + 2)
  }
  if (under === UNDER.dotted) line(at, [1, 2])
  if (under === UNDER.dashed) line(at, [4, 2])
  if (under === UNDER.curly) {
    ctx.setLineDash([])
    ctx.beginPath()
    for (let i = 0; i <= width; i += 2) ctx.lineTo(x + i, at + (i % 4 === 0 ? -1 : 1))
    ctx.stroke()
  }
  if (flags & TERM_FLAG.strikethrough) line(top + m.h / 2)
  if (flags & TERM_FLAG.overline) line(top + 0.5)
  ctx.setLineDash([])
}

const ascii = (text: string): boolean => text.length === 1 && text.charCodeAt(0) >= 0x20 && text.charCodeAt(0) < 0x7f

/** Draws the rows that changed: each row's backgrounds, then its text in runs of one style, then the selection and the cursor over it. */
export function paint(
  ctx: CanvasRenderingContext2D,
  state: TermState,
  rows: Iterable<number>,
  look: TermLook,
  m: Metrics,
  opts: { cursor: boolean; focused: boolean; selection: Selected | null }
): void {
  ctx.textBaseline = "alphabetic"
  for (const y of rows) {
    const line = state.lines[y]
    if (!line) continue
    const top = y * m.h
    ctx.fillStyle = look.bg
    ctx.fillRect(0, top, state.cols * m.w, m.h)
    for (let x = 0; x < state.cols; x++) {
      const { bg } = colours(line.styles[x]!, look)
      if (!bg) continue
      let end = x + 1
      while (end < state.cols && colours(line.styles[end]!, look).bg === bg) end++
      ctx.fillStyle = bg
      ctx.fillRect(x * m.w, top, (end - x) * m.w, m.h)
      x = end - 1
    }
    for (let x = 0; x < state.cols; x++) {
      const text = line.cells[x]!
      if (text === "" || text === " ") continue
      const style = line.styles[x]!
      if (style.flags & TERM_FLAG.invisible) continue
      let run = text
      let end = x + 1
      if (ascii(text)) while (end < state.cols && line.styles[end] === style && ascii(line.cells[end]!)) run += line.cells[end++]
      const wide = line.cells[x + 1] === "" ? 2 : 1
      const { fg } = colours(style, look)
      ctx.font = style.flags & TERM_FLAG.bold ? look.bold : look.font
      if (style.flags & TERM_FLAG.italic) ctx.font = [ITALIC, ctx.font].join(" ")
      ctx.globalAlpha = style.flags & TERM_FLAG.faint ? FAINT : 1
      ctx.fillStyle = fg
      ctx.strokeStyle = fg
      ctx.fillText(run, x * m.w, top + m.baseline, (ascii(text) ? end - x : wide) * m.w + m.w / 2)
      if (style.flags & (TERM_FLAG.underline | TERM_FLAG.strikethrough | TERM_FLAG.overline)) decorate(ctx, style.flags, x * m.w, top, (ascii(text) ? end - x : wide) * m.w, m)
      ctx.globalAlpha = 1
      x = (ascii(text) ? end : x + wide) - 1
    }
    if (opts.selection)
      for (let x = 0; x < state.cols; x++) {
        if (!inSelection(opts.selection, x, y)) continue
        let end = x + 1
        while (end < state.cols && inSelection(opts.selection, end, y)) end++
        ctx.fillStyle = look.selection
        ctx.fillRect(x * m.w, top, (end - x) * m.w, m.h)
        x = end - 1
      }
    const c = state.cursor
    if (c && c.y === y && opts.cursor) {
      const cx = c.x * m.w
      const wide = line.cells[c.x + 1] === "" ? 2 : 1
      const shape = opts.focused ? c.style : "hollow"
      ctx.fillStyle = look.ink
      ctx.strokeStyle = look.ink
      const px = 1 / m.dpr
      if (shape === "bar") ctx.fillRect(cx, top, 2 * px, m.h)
      else if (shape === "underline") ctx.fillRect(cx, top + m.h - 2 * px, wide * m.w, 2 * px)
      else if (shape === "hollow") {
        ctx.lineWidth = px
        ctx.strokeRect(cx + px / 2, top + px / 2, wide * m.w - px, m.h - px)
      } else {
        ctx.fillRect(cx, top, wide * m.w, m.h)
        const under = line.cells[c.x]
        if (under && under !== " ") {
          ctx.font = line.styles[c.x]!.flags & TERM_FLAG.bold ? look.bold : look.font
          ctx.fillStyle = look.cursorInk
          ctx.fillText(under, cx, top + m.baseline)
        }
      }
    }
  }
}
