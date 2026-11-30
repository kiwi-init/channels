import "~/styles/term.css"

import { useEffect, useRef, useState } from "react"

import type { TermEvent } from "../../../desktop/src/bridge.ts"
import { IME_CODE, type TermMouse, type TermMouseButton } from "@kiwi/core/term-frame.ts"
import { t } from "~/i18n/i18n"
import { onMac } from "~/kit/keys"
import { writeClipboard } from "~/kit/toasts"
import { meant } from "./keys.ts"
import { applyFrame, emptyState, textBetween, type TermState } from "./model.ts"
import { measure, paint, type Metrics, type Selected, type TermLook } from "./paint.ts"
import { termPort } from "./port.ts"
import { hexOf, sendTheme } from "./theme.ts"

const BLINK_MS = 530
const IME_CHUNK = 32
const WHEEL_LINE = 1

type Shown = { kind: "open" } | { kind: "ended" } | { kind: "failed"; why: string }

function lookOf(el: HTMLElement): TermLook {
  const css = getComputedStyle(el)
  const v = (name: string): string => css.getPropertyValue(name).trim()
  const size = Number.parseFloat(css.fontSize)
  const family = v("--mono") || "monospace"
  return { bg: v("--bg"), ink: v("--ink"), cursorInk: v("--on-ink"), selection: v("--selection"), font: `400 ${size}px ${family}`, bold: `700 ${size}px ${family}`, size }
}

const reduced = (): boolean => document.documentElement.dataset.motion === "reduced" || matchMedia("(prefers-reduced-motion: reduce)").matches

/** A pane of Channels' own tmux, drawn from the daemon's frames: no terminal emulator in the page. */
export function TerminalPanel({ pane }: { pane: string }) {
  const wrap = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const [shown, setShown] = useState<Shown>(() => (termPort() ? { kind: "open" } : { kind: "failed", why: t("term.old.app") }))

  useEffect(() => {
    const b = termPort()
    const box = wrap.current
    const cv = canvas.current
    const ctx = cv?.getContext("2d", { alpha: false })
    if (!box || !cv || !ctx || !b) return
    let term: string | null = null
    let state: TermState = emptyState()
    let look = lookOf(box)
    let m: Metrics = measure(ctx, look, devicePixelRatio)
    let pending: Set<number> | "all" = "all"
    let raf = 0
    let focused = document.activeElement === input.current
    let blinkOn = true
    let selection: Selected | null = null
    let dragFrom: { x: number; y: number } | null = null
    let held: TermMouseButton | null = null
    let wheel = 0
    let back = false
    let asked = { cols: 0, rows: 0 }
    let gone = false

    const inner = (): { w: number; h: number } => {
      const css = getComputedStyle(box)
      const px = (v: string): number => Number.parseFloat(v) || 0
      return { w: box.clientWidth - px(css.paddingLeft) - px(css.paddingRight), h: box.clientHeight - px(css.paddingTop) - px(css.paddingBottom) }
    }
    const fit = (): { cols: number; rows: number } => {
      const { w, h } = inner()
      return { cols: Math.max(2, Math.floor(w / m.w)), rows: Math.max(1, Math.floor(h / m.h)) }
    }

    const size = (): void => {
      cv.width = Math.round(state.cols * m.w * m.dpr)
      cv.height = Math.round(state.rows * m.h * m.dpr)
      cv.style.width = `${state.cols * m.w}px`
      cv.style.height = `${state.rows * m.h}px`
      ctx.setTransform(m.dpr, 0, 0, m.dpr, 0, 0)
    }

    const draw = (): void => {
      raf = 0
      if (pending === "all") size()
      const rows = pending === "all" ? state.lines.keys() : pending
      paint(ctx, state, rows, look, m, { cursor: blinkOn, focused, selection })
      pending = new Set()
    }

    const dirty = (rows: Set<number> | "all"): void => {
      if (rows === "all" || pending === "all") pending = "all"
      else for (const y of rows) pending.add(y)
      raf ||= requestAnimationFrame(draw)
    }

    const cursorRow = (): void => {
      if (state.cursor) dirty(new Set([state.cursor.y]))
    }

    const blink = setInterval(() => {
      if (!state.cursor?.blinking || !focused || reduced()) {
        if (!blinkOn) {
          blinkOn = true
          cursorRow()
        }
        return
      }
      blinkOn = !blinkOn
      cursorRow()
    }, BLINK_MS)

    const take = (frame: Parameters<typeof applyFrame>[1]): void => {
      const next = applyFrame(state, frame)
      state = next.state
      blinkOn = true
      dirty(next.changed)
    }

    const off = b.onTerm((e: TermEvent) => {
      if (e.term !== term) return
      if ("ended" in e) {
        gone = true
        setShown({ kind: "ended" })
        return
      }
      take(e.frame)
    })

    asked = fit()
    void b.termOpen(pane, asked.cols, asked.rows).then((opened) => {
      if (gone) {
        if (opened.ok) void b.termClose(opened.term)
        return
      }
      if (!opened.ok) {
        setShown({ kind: "failed", why: opened.detail })
        return
      }
      term = opened.term
      take(opened.frame)
    })

    const tellTheme = (): void => {
      const fg = hexOf(ctx, look.ink)
      const bg = hexOf(ctx, look.bg)
      if (fg && bg) sendTheme(b, { fg, bg, cursor: fg })
    }
    tellTheme()
    const restyle = (): void => {
      look = lookOf(box)
      tellTheme()
      dirty("all")
    }
    const themed = new MutationObserver(restyle)
    themed.observe(document.documentElement, { attributes: true, attributeFilter: ["style", "data-theme", "class"] })
    const scheme = matchMedia("(prefers-color-scheme: dark)")
    scheme.addEventListener("change", restyle)

    const resized = new ResizeObserver(() => {
      const was = m
      look = lookOf(box)
      m = measure(ctx, look, devicePixelRatio)
      const want = fit()
      if (term && (want.cols !== asked.cols || want.rows !== asked.rows)) {
        asked = want
        void b.termSize(term, want.cols, want.rows)
      }
      if (was.w !== m.w || was.h !== m.h || was.dpr !== m.dpr) dirty("all")
    })
    resized.observe(box)

    const cellAt = (e: { clientX: number; clientY: number }): { x: number; y: number } => {
      const r = cv.getBoundingClientRect()
      return { x: Math.min(Math.max((e.clientX - r.left) / m.w, 0), state.cols - 0.001), y: Math.min(Math.max((e.clientY - r.top) / m.h, 0), state.rows - 0.001) }
    }
    const whole = (at: { x: number; y: number }) => ({ x: Math.floor(at.x), y: Math.floor(at.y) })
    const mods = (e: MouseEvent | WheelEvent) => ({ shift: e.shiftKey, ctrl: e.ctrlKey, alt: e.altKey, meta: e.metaKey })
    const report = (ev: TermMouse): void => {
      if (term) void b.termMouse?.(term, ev)
    }
    const buttonOf = (n: number): TermMouseButton | null => (n === 0 ? "left" : n === 1 ? "middle" : n === 2 ? "right" : null)
    const select = (next: Selected | null): void => {
      const rows = new Set<number>()
      for (const s of [selection, next]) if (s) for (let y = Math.min(s.from.y, s.to.y); y <= Math.max(s.from.y, s.to.y); y++) rows.add(y)
      selection = next
      dirty(rows)
    }

    const down = (e: PointerEvent): void => {
      e.preventDefault()
      input.current?.focus({ preventScroll: true })
      const at = cellAt(e)
      const button = buttonOf(e.button)
      if (state.mouse && button && !e.shiftKey) {
        held = button
        cv.setPointerCapture(e.pointerId)
        report({ action: "press", button, ...at, ...mods(e) })
        return
      }
      if (e.button !== 0) return
      cv.setPointerCapture(e.pointerId)
      dragFrom = whole(at)
      select(null)
    }
    const move = (e: PointerEvent): void => {
      const at = cellAt(e)
      if (state.mouse && (held || !dragFrom)) {
        report({ action: "motion", ...(held ? { button: held } : {}), ...at, held: !!held, ...mods(e) })
        return
      }
      if (dragFrom) select({ from: dragFrom, to: whole(at) })
    }
    const up = (e: PointerEvent): void => {
      if (held) {
        report({ action: "release", button: held, ...cellAt(e), ...mods(e) })
        held = null
        return
      }
      dragFrom = null
      if (selection && selection.from.x === selection.to.x && selection.from.y === selection.to.y) select(null)
    }
    const scroll = (e: WheelEvent): void => {
      e.preventDefault()
      wheel += e.deltaMode === WheelEvent.DOM_DELTA_LINE ? e.deltaY * m.h : e.deltaY
      const lines = Math.trunc(wheel / m.h / WHEEL_LINE)
      if (!lines) return
      wheel -= lines * m.h * WHEEL_LINE
      if (state.mouse && !e.shiftKey) {
        const at = cellAt(e)
        for (let i = 0; i < Math.min(Math.abs(lines), 10); i++) report({ action: "press", button: lines < 0 ? "wheelUp" : "wheelDown", ...at, ...mods(e) })
        return
      }
      if (!term) return
      back = true
      void b.termScroll(term, lines)
    }
    cv.addEventListener("pointerdown", down)
    cv.addEventListener("pointermove", move)
    cv.addEventListener("pointerup", up)
    cv.addEventListener("wheel", scroll, { passive: false })

    const key = (e: KeyboardEvent): void => {
      const what = meant(e, onMac())
      if (what.to === "program") {
        e.preventDefault()
        if (selection) select(null)
        if (!term) return
        if (back) void b.termScroll(term, "bottom")
        back = false
        void b.termKeys(term, what.key)
        return
      }
      if (what.to === "copy" && !selection) e.preventDefault()
    }
    const copy = (e: ClipboardEvent): void => {
      if (!selection) return
      e.preventDefault()
      const text = textBetween(state, selection.from, selection.to)
      if (e.clipboardData) e.clipboardData.setData("text/plain", text)
      else void writeClipboard(text)
    }
    const paste = (e: ClipboardEvent): void => {
      e.preventDefault()
      const text = e.clipboardData?.getData("text/plain") ?? ""
      if (text && term) void b.termPaste(term, text)
    }
    const composed = (e: CompositionEvent): void => {
      const text = e.data
      if (input.current) input.current.value = ""
      if (!text || !term) return
      const points = [...text]
      for (let i = 0; i < points.length; i += IME_CHUNK) void b.termKeys(term, { code: IME_CODE, text: points.slice(i, i + IME_CHUNK).join("") })
    }
    const focus = (on: boolean) => () => {
      focused = on
      blinkOn = true
      cursorRow()
    }
    const ta = input.current
    ta?.addEventListener("keydown", key)
    ta?.addEventListener("copy", copy)
    ta?.addEventListener("paste", paste)
    ta?.addEventListener("compositionend", composed)
    const onFocus = focus(true)
    const onBlur = focus(false)
    ta?.addEventListener("focus", onFocus)
    ta?.addEventListener("blur", onBlur)

    return () => {
      gone = true
      off()
      clearInterval(blink)
      cancelAnimationFrame(raf)
      resized.disconnect()
      themed.disconnect()
      scheme.removeEventListener("change", restyle)
      cv.removeEventListener("pointerdown", down)
      cv.removeEventListener("pointermove", move)
      cv.removeEventListener("pointerup", up)
      cv.removeEventListener("wheel", scroll)
      ta?.removeEventListener("keydown", key)
      ta?.removeEventListener("copy", copy)
      ta?.removeEventListener("paste", paste)
      ta?.removeEventListener("compositionend", composed)
      ta?.removeEventListener("focus", onFocus)
      ta?.removeEventListener("blur", onBlur)
      if (term) void b.termClose(term)
    }
  }, [pane])

  return (
    <div
      className="term"
      ref={wrap}
      onMouseDown={(e) => {
        e.preventDefault()
        input.current?.focus({ preventScroll: true })
      }}
    >
      <canvas ref={canvas} className="term-screen" role="img" aria-label={t("term.label")} />
      <textarea ref={input} className="term-input" aria-label={t("term.label")} autoCapitalize="off" autoCorrect="off" autoComplete="off" spellCheck={false} />
      {shown.kind !== "open" && <p className="term-note">{shown.kind === "ended" ? t("term.ended") : t("term.failed", { why: shown.why })}</p>}
    </div>
  )
}
