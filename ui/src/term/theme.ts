import type { TermPort } from "./port.ts"

export interface SentTheme {
  fg: string
  bg: string
  cursor: string
}

const HEX = /^#[0-9a-f]{6}$/

let sent = ""

/** A CSS colour as #rrggbb, through the canvas, which resolves any colour the theme uses; null when it has transparency. */
export function hexOf(ctx: CanvasRenderingContext2D, css: string): string | null {
  ctx.fillStyle = "#000000"
  ctx.fillStyle = css
  const got = String(ctx.fillStyle).toLowerCase()
  return HEX.test(got) ? got : null
}

/** Tells the daemon the colours the person sees, once per change: programs that ask the terminal for its colours hear them. */
export function sendTheme(port: TermPort, theme: SentTheme): void {
  const key = `${theme.fg} ${theme.bg} ${theme.cursor}`
  if (key === sent || typeof port.termTheme !== "function") return
  sent = key
  void port.termTheme(theme).catch(() => {
    sent = ""
  })
}
