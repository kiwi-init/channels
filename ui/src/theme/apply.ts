import { useSyncExternalStore } from "react"

const query = (): MediaQueryList => matchMedia("(prefers-color-scheme: dark)")

const systemDark = (): boolean => query().matches

export const useSystemDark = (): boolean =>
  useSyncExternalStore((l) => {
    const m = query()
    m.addEventListener("change", l)
    return () => m.removeEventListener("change", l)
  }, systemDark)
