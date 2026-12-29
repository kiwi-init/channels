import { useCallback, useState } from "react"

const NEARLY_WHOLE = 0.9

function around(row: HTMLElement): HTMLElement[] {
  const found: HTMLElement[] = []
  for (let up = row.parentElement; up; up = up.parentElement) found.push(up)
  return found
}

function cutoffOf(row: HTMLElement, boxes: readonly HTMLElement[]): number {
  const scrollers = boxes.filter((box) => /auto|scroll/.test(getComputedStyle(box).overflowY))
  const fits = [window.innerHeight / row.getBoundingClientRect().height, ...scrollers.map((s) => s.clientHeight / row.offsetHeight)]
  return Math.fround(NEARLY_WHOLE * Math.min(1, ...fits.filter((share) => share > 0)))
}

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
    const boxes = around(row)
    let cutoff: number | undefined
    let watcher: IntersectionObserver | undefined
    const measure = () => {
      const next = cutoffOf(row, boxes)
      if (next === cutoff) return
      cutoff = next
      watcher?.disconnect()
      watcher = new IntersectionObserver(
        (entries) => {
          const last = entries.at(-1)
          if (last) mark(last.intersectionRatio >= next)
        },
        { threshold: next }
      )
      watcher.observe(row)
    }
    measure()
    const sizes = new ResizeObserver(measure)
    for (const each of [row, ...boxes]) sizes.observe(each)
    window.addEventListener("resize", measure)
    return () => {
      window.removeEventListener("resize", measure)
      sizes.disconnect()
      watcher?.disconnect()
      gone()
    }
  }, [])
  return { displayed, missed, watch }
}
