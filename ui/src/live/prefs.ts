import { useMemo, useSyncExternalStore } from "react"

import { setAccessibilityOption, useAccessibilityOption } from "@kiwi/app/accessibility.ts"
import { setAppearance, setTextFont, setTextSize, useAppearance, useTextFont, useTextSize, type TextSize } from "@kiwi/app/theme.ts"
import type { Prefs } from "~/model"

type Own = Pick<Prefs, "muted">

const KEY = "ui.prefs"
const DEFAULTS: Own = { muted: [] }
const SIZES: readonly TextSize[] = ["small", "default", "large", "larger", "largest"]
const listeners = new Set<() => void>()
let own: Own | null = null

type Store = Pick<Storage, "getItem" | "setItem">

export function readPrefs(store: Store): Own {
  const raw = JSON.parse(store.getItem(KEY) ?? "{}") as Partial<Own>
  const read: Own = {
    muted: Array.isArray(raw.muted) ? [...new Set(raw.muted.filter((k): k is string => typeof k === "string" && !!k))].slice(0, 500) : [],
  }
  if (Object.keys(raw).some((key) => !(key in read))) {
    try {
      store.setItem(KEY, JSON.stringify(read))
    } catch {
      // Without room it is tried again at the next start; what is old in it is never read.
    }
  }
  return read
}

function readOwn(): Own {
  if (own) return own
  try {
    own = readPrefs(localStorage)
  } catch {
    own = DEFAULTS
  }
  return own
}

function writeOwn(next: Own): void {
  own = next
  try {
    localStorage.setItem(KEY, JSON.stringify(next))
  } catch {
    // Without storage the choice lasts until the page reloads: nothing else to keep it in.
  }
  for (const l of listeners) l()
}

export const ownPrefs = (): Own => readOwn()

export function storedMode(): Prefs["theme"] {
  const mode = document.documentElement.dataset.theme
  return mode === "dark" || mode === "light" ? mode : "system"
}

export function usePrefs(): Prefs {
  const theme = useAppearance()
  const size = useTextSize()
  const font = useTextFont()
  const reduceMotion = useAccessibilityOption("reduce-motion")
  const reduceTransparency = useAccessibilityOption("reduce-transparency")
  const mine = useSyncExternalStore((l) => {
    listeners.add(l)
    return () => void listeners.delete(l)
  }, readOwn)
  return useMemo(() => ({ theme, textSize: SIZES.indexOf(size) - 1, font, reduceMotion, reduceTransparency, ...mine }), [theme, size, font, reduceMotion, reduceTransparency, mine])
}

export function setPrefs(p: Partial<Prefs>): void {
  if (p.theme) setAppearance(p.theme)
  if (p.textSize !== undefined) setTextSize(SIZES[Math.min(Math.max(Math.round(p.textSize) + 1, 0), SIZES.length - 1)] ?? "default")
  if (p.font !== undefined) setTextFont(p.font)
  if (p.reduceMotion !== undefined) setAccessibilityOption("reduce-motion", p.reduceMotion)
  if (p.reduceTransparency !== undefined) setAccessibilityOption("reduce-transparency", p.reduceTransparency)
  if (p.muted !== undefined) writeOwn({ muted: p.muted })
}
