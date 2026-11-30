import type { KiwiBridge } from "../../../desktop/src/bridge.ts"
import { bridge } from "@kiwi/secrets/secrets.ts"

export type TermPort = Pick<KiwiBridge, "termOpen" | "termKeys" | "termPaste" | "termSize" | "termScroll" | "termClose" | "onTerm"> & Partial<Pick<KiwiBridge, "termMouse" | "termTheme">>

let stand: TermPort | null = null

/** The demo's own terminal, in a page with no app around it. */
export function standInTerm(port: TermPort): void {
  stand = port
}

/** The app's terminal calls, or null in an app too old to have them. */
export function termPort(): TermPort | null {
  if (stand) return stand
  const b = bridge()
  return b && typeof b.termOpen === "function" && typeof b.onTerm === "function" ? b : null
}
