import { useCallback, useState } from "react"

const NEARLY_WHOLE = 0.9

export interface Displayed {
  displayed: ReadonlySet<string>
  watch: (row: HTMLElement | null) => (() => void) | undefined
}

export function useDisplayed(): Displayed {
  const [displayed, show] = useState<ReadonlySet<string>>(() => new Set())
  const watch = useCallback((row: HTMLElement | null) => {
    const key = row?.dataset.decides
    if (!row || key === undefined) return undefined
    const mark = (on: boolean) =>
      show((was) => {
        if (was.has(key) === on) return was
        const next = new Set(was)
        if (on) next.add(key)
        else next.delete(key)
        return next
      })
    if (typeof IntersectionObserver === "undefined") {
      mark(true)
      return () => mark(false)
    }
    const watcher = new IntersectionObserver((entries) => mark((entries.at(-1)?.intersectionRatio ?? 0) >= NEARLY_WHOLE), { threshold: NEARLY_WHOLE })
    watcher.observe(row)
    return () => {
      watcher.disconnect()
      mark(false)
    }
  }, [])
  return { displayed, watch }
}
