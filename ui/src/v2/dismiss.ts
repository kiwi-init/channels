import { type RefObject, useEffect } from "react"

const dismissing: (() => void)[] = []

function escapeTop(e: KeyboardEvent) {
  const top = dismissing.at(-1)
  if (e.key !== "Escape" || e.defaultPrevented || !top) return
  e.preventDefault()
  top()
}

export function useEscape(open: boolean, close: () => void) {
  useEffect(() => {
    if (!open) return
    const mine = () => close()
    dismissing.push(mine)
    if (dismissing.length === 1) window.addEventListener("keydown", escapeTop)
    return () => {
      dismissing.splice(dismissing.indexOf(mine), 1)
      if (!dismissing.length) window.removeEventListener("keydown", escapeTop)
    }
  }, [open, close])
}

export function useDismiss(open: boolean, close: () => void, root: RefObject<HTMLElement | null>) {
  useEscape(open, close)
  useEffect(() => {
    if (!open) return
    const down = (e: PointerEvent) => {
      const target = e.target as Element
      if (root.current && !root.current.contains(target) && !target.closest?.(`[aria-controls="${root.current.id}"]`)) close()
    }
    window.addEventListener("pointerdown", down)
    return () => window.removeEventListener("pointerdown", down)
  }, [open, close, root])
}
