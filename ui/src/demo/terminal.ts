import type { TermEvent } from "../../../desktop/src/bridge.ts"
import type { TermFrame } from "@kiwi/core/term-frame.ts"
import { standInTerm } from "~/term/port"
import recorded from "./term-frame.json"

/** A terminal for the demo: Claude Code mid-turn, as the daemon framed it from a recorded screen. */
export function demoTerminal(): void {
  const frame = recorded as TermFrame
  const heard = new Set<(e: TermEvent) => void>()
  const calls: unknown[][] = []
  ;(window as unknown as { demoTermCalls: unknown[][] }).demoTermCalls = calls
  const took =
    (name: string) =>
    async (...args: unknown[]): Promise<void> =>
      void calls.push([name, ...args.slice(1)])
  standInTerm({
    termOpen: async (pane, cols, rows) => {
      calls.push(["termOpen", pane, cols, rows])
      return { ok: true, term: `demo-${pane}`, pane, frame }
    },
    termKeys: took("termKeys"),
    termPaste: took("termPaste"),
    termSize: took("termSize"),
    termScroll: took("termScroll"),
    termMouse: took("termMouse"),
    termTheme: async (theme) => void calls.push(["termTheme", theme]),
    termClose: took("termClose"),
    onTerm: (cb) => {
      heard.add(cb)
      return () => void heard.delete(cb)
    },
  })
}
