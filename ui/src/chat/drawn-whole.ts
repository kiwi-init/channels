import { useLayoutEffect, useRef, type RefObject } from "react"

const WHOLE_MS = 1000

export function useDrawnWhole(scroller: RefObject<HTMLElement | null>, content: RefObject<HTMLElement | null>, ready = true): RefObject<boolean> {
  const revealed = useRef(false)
  useLayoutEffect(() => {
    const box = scroller.current
    const rows = content.current
    if (!ready || !box || !rows) return
    const unfinished = () => {
      const view = box.getBoundingClientRect()
      return [...rows.querySelectorAll(".md-plain, .lazy-wait")].some((el) => {
        const row = el.closest("[data-seq], section.blk") ?? (el.classList.contains("md-plain") ? el : null)
        if (!row) return true
        const at = row.getBoundingClientRect()
        return at.bottom > view.top && at.top < view.bottom
      })
    }
    if (!unfinished()) {
      revealed.current = true
      return
    }
    rows.setAttribute("data-unfinished", "")
    const since = performance.now()
    let frame = 0
    const look = () => {
      if (unfinished() && performance.now() - since < WHOLE_MS) frame = requestAnimationFrame(look)
      else {
        revealed.current = true
        rows.removeAttribute("data-unfinished")
      }
    }
    frame = requestAnimationFrame(look)
    return () => {
      cancelAnimationFrame(frame)
      rows.removeAttribute("data-unfinished")
    }
  }, [scroller, content, ready])
  return revealed
}
