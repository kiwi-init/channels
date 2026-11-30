import type { TermKey } from "@kiwi/core/term-frame.ts"

export interface KeyLike {
  code: string
  key: string
  shiftKey: boolean
  ctrlKey: boolean
  altKey: boolean
  metaKey: boolean
  repeat: boolean
  isComposing: boolean
}

export type KeyMeant = { to: "program"; key: TermKey } | { to: "copy" } | { to: "paste" } | { to: "app" } | { to: "ime" }

const CODE = /^[A-Za-z0-9]{1,24}$/
const MODIFIER = /^(?:Shift|Control|Alt|Meta|OS|CapsLock|Fn)(?:Left|Right)?$/

/** What a key pressed in the panel is for: the program, copy, paste, the app's own shortcuts, or an IME still composing. */
export function meant(e: KeyLike, mac: boolean): KeyMeant {
  if (e.isComposing || e.key === "Process") return { to: "ime" }
  const k = e.key.toLowerCase()
  if (mac ? e.metaKey && k === "c" : e.ctrlKey && e.shiftKey && k === "c") return { to: "copy" }
  if (mac ? e.metaKey && k === "v" : e.ctrlKey && e.shiftKey && k === "v") return { to: "paste" }
  if (mac && e.metaKey) return { to: "app" }
  if (MODIFIER.test(e.code) || !CODE.test(e.code)) return { to: "app" }
  const typed = [...e.key].length === 1 && e.key !== "Dead" ? e.key : undefined
  return {
    to: "program",
    key: {
      code: e.code,
      ...(typed ? { text: typed } : {}),
      shift: e.shiftKey,
      ctrl: e.ctrlKey,
      alt: e.altKey,
      meta: !mac && e.metaKey,
      action: e.repeat ? "repeat" : "press",
    },
  }
}
