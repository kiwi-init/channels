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

function focusablesIn(container: ParentNode | null): HTMLElement[] {
  if (!container) return []
  return [...container.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(isFocusable)
}

function fallbackTarget(): HTMLElement | null {
  for (const selector of [".v2-bar", "main"]) {
    for (const el of document.querySelectorAll<HTMLElement>(selector)) {
      const target = focusablesIn(el)[0]
      if (target) return target
    }
  }
  return null
}

function onTab(e: KeyboardEvent) {
  const box = traps.at(-1)?.current
  if (e.key !== "Tab" || !box || document.querySelector("dialog[open]")) return
  const toastNodes = [...document.querySelectorAll<HTMLElement>(".toasts")].flatMap(focusablesIn)
  const all = [...focusablesIn(box), ...toastNodes]
  const first = all[0]
  const last = all.at(-1)
  const at = document.activeElement as HTMLElement | null
  if (!first || !last) return e.preventDefault()
  const idx = at ? all.indexOf(at) : -1
  if (idx < 0 || (e.shiftKey ? idx === 0 : idx === all.length - 1)) {
    e.preventDefault()
    ;(e.shiftKey ? last : first).focus()
    return
  }
  const next = all[idx + (e.shiftKey ? -1 : 1)]!
  if (box.contains(at) !== box.contains(next)) {
    e.preventDefault()
    next.focus()
  }
}

const focused = (): HTMLElement | null => (typeof HTMLElement !== "undefined" && document.activeElement instanceof HTMLElement ? document.activeElement : null)

export function pushTrap(root: RefObject<HTMLElement | null>, from: HTMLElement | null = null): () => void {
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
    if (!lost) return
    const under = traps.at(-1)?.current ?? null
    const target = from?.isConnected ? from : under ? (focusablesIn(under)[0] ?? under) : fallbackTarget()
    target?.focus({ preventScroll: true })
  }
}

export function useTrap(root: RefObject<HTMLElement | null>) {
  const [from] = useState(focused)
  useEffect(() => pushTrap(root, from), [root, from])
}
