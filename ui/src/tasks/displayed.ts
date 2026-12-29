import { useCallback, useState } from "react"

const NEARLY_WHOLE = 0.9
const STEPS = Array.from({ length: 51 }, (_, i) => i / 50)

function viewHeight(row: HTMLElement): number {
  for (let up = row.parentElement; up; up = up.parentElement)
    if (up.scrollHeight > up.clientHeight && /auto|scroll/.test(getComputedStyle(up).overflowY)) return Math.min(up.clientHeight, window.innerHeight)
  return window.innerHeight
}

const inSight = (row: HTMLElement, seen: IntersectionObserverEntry): boolean =>
  seen.intersectionRatio >= NEARLY_WHOLE || (seen.isIntersecting && seen.intersectionRect.height >= NEARLY_WHOLE * viewHeight(row))

export interface Displayed {
  displayed: ReadonlySet<string>
  missed: ReadonlySet<string>
  watch: (row: HTMLElement | null) => (() => void) | undefined
}

const without = (was: ReadonlySet<string>, key: string): ReadonlySet<string> => (was.has(key) ? new Set([...was].filter((k) => k !== key)) : was)
const including = (was: ReadonlySet<string>, key: string): ReadonlySet<string> => (was.has(key) ? was : new Set([...was, key]))

export function useDisplayed(): Displayed {
  const [displayed, show] = useState<ReadonlySet<string>>(() => new Set())
  const [missed, miss] = useState<ReadonlySet<string>>(() => new Set())
  const watch = useCallback((row: HTMLElement | null) => {
    const key = row?.dataset.decides
    if (!row || key === undefined) return undefined
    const gone = () => {
      show((was) => without(was, key))
      miss((was) => without(was, key))
    }
    let reported = false
    const mark = (on: boolean) => {
      show((was) => (on ? including(was, key) : without(was, key)))
      if (on) miss((was) => without(was, key))
      else if (!reported) miss((was) => including(was, key))
      reported = true
    }
    if (typeof IntersectionObserver === "undefined") {
      mark(true)
      return gone
    }
    const watcher = new IntersectionObserver(
      (entries) => {
        const last = entries.at(-1)
        if (last) mark(inSight(row, last))
      },
      { threshold: STEPS }
    )
    watcher.observe(row)
    return () => {
      watcher.disconnect()
      gone()
    }
  }, [])
  return { displayed, missed, watch }
}
