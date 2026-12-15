import { type RefObject, useEffect, useState } from "react"

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
const traps: RefObject<HTMLElement | null>[] = []

function onTab(e: KeyboardEvent) {
  const box = traps.at(-1)?.current
  if (e.key !== "Tab" || !box || document.querySelector("dialog[open]")) return
  const all = [...box.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((n) => n.getClientRects().length > 0)
  const first = all[0]
  const last = all.at(-1)
  const at = document.activeElement
  if (!first || !last) return e.preventDefault()
  if (!box.contains(at) || (e.shiftKey ? at === first : at === last)) {
    e.preventDefault()
    ;(e.shiftKey ? last : first).focus()
  }
}

const focused = (): HTMLElement | null => (typeof HTMLElement !== "undefined" && document.activeElement instanceof HTMLElement ? document.activeElement : null)

export function useTrap(root: RefObject<HTMLElement | null>) {
  const [from] = useState(focused)
  useEffect(() => {
    const box = root.current
    if (box && !box.contains(document.activeElement)) {
      const wanted = box.querySelector<HTMLElement>("[autofocus]")
      if (!wanted && !box.hasAttribute("tabindex")) box.setAttribute("tabindex", "-1")
      ;(wanted ?? box).focus({ preventScroll: true })
    }
    traps.push(root)
    if (traps.length === 1) document.addEventListener("keydown", onTab, true)
    return () => {
      traps.splice(traps.indexOf(root), 1)
      if (!traps.length) document.removeEventListener("keydown", onTab, true)
      if (!box?.isConnected && from?.isConnected) from.focus()
    }
  }, [root, from])
}
