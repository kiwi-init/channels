import { type RefObject, useEffect, useState } from "react"

import { openMenu } from "~/kit/menu-open"

const FOCUSABLE =
  'a[href], area[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), summary, [contenteditable]:not([contenteditable="false"]), audio[controls], video[controls], iframe, [tabindex]:not([tabindex="-1"])'
const traps: RefObject<HTMLElement | null>[] = []

function isFocusable(n: HTMLElement): boolean {
  if (n.getClientRects().length === 0) return false
  if (n.closest("[inert]")) return false
  const vis = getComputedStyle(n).visibility
  return vis !== "hidden" && vis !== "collapse"
}

function onTab(e: KeyboardEvent) {
  const box = traps.at(-1)?.current
  if (e.key !== "Tab" || !box || document.querySelector("dialog[open]")) return
  const all = [...box.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(isFocusable)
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
    openMenu.set(null)
    const box = root.current
    if (box && !box.contains(document.activeElement)) {
      const wanted = box.querySelector<HTMLElement>("[autofocus]")
      if (!wanted && !box.hasAttribute("tabindex")) box.setAttribute("tabindex", "-1")
      ;(wanted ?? box).focus({ preventScroll: true })
    }
    traps.push(root)
    if (traps.length === 1) document.addEventListener("keydown", onTab, true)
    return () => {
      const at = traps.indexOf(root)
      if (at >= 0) traps.splice(at, 1)
      if (!traps.length) document.removeEventListener("keydown", onTab, true)
      const active = document.activeElement
      const lost = !active || active === document.body || active === document.documentElement || (!!box && box.contains(active))
      if (lost && from?.isConnected) from.focus({ preventScroll: true })
    }
  }, [root, from])
}
