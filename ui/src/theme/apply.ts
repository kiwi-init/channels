import { useSyncExternalStore } from "react"

import type { ColorTheme } from "~/theme/derive"

let preview: ColorTheme | null = null
const listeners = new Set<() => void>()

export function setPreview(theme: ColorTheme | null): void {
  preview = theme
  for (const l of listeners) l()
}

export const usePreview = (): ColorTheme | null =>
  useSyncExternalStore(
    (l) => {
      listeners.add(l)
      return () => void listeners.delete(l)
    },
    () => preview
  )

const query = (): MediaQueryList => matchMedia("(prefers-color-scheme: dark)")

const systemDark = (): boolean => query().matches

export const useSystemDark = (): boolean =>
  useSyncExternalStore((l) => {
    const m = query()
    m.addEventListener("change", l)
    return () => m.removeEventListener("change", l)
  }, systemDark)
