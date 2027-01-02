import { type RefObject, useEffect, useEffectEvent } from "react"

import type { Front } from "~/kit/commands"
import { dialogOpen } from "~/kit/keys"
import { openMenu } from "~/kit/menu-open"

const NATIVE_OVERLAY = "dialog[open], [popover]:popover-open"
const FLOATING_OVERLAY = ".rail-menu, .menu, .v2-scrim, .toasts, dialog, [popover]:popover-open"

type Layer = { close: () => void; modal: boolean; shows: () => string | undefined }

const layers: Layer[] = []
const asks: { ask: () => void; over: Layer | null }[] = []

function topLayer(): Layer | null {
  for (let i = layers.length - 1; i >= 0; i--) {
    if (layers[i]!.modal) return layers[i]!
  }
  return layers.at(-1) ?? null
}

function nativeOverlayOpen(): boolean {
  return !!document.querySelector(NATIVE_OVERLAY)
}

function escapeId(id: string): string {
  return typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(id) : id
}

function elementOf(target: EventTarget | null): Element | null {
  if (!target) return null
  if (typeof Element !== "undefined" && target instanceof Element) return target
  if (typeof Node !== "undefined" && target instanceof Node) return target.parentElement
  return typeof (target as { closest?: unknown }).closest === "function" ? (target as Element) : null
}

export function scrimDismiss(e: { target: EventTarget | null; currentTarget: EventTarget | null }, close: () => void, allowed = true): void {
  if (!allowed || e.target !== e.currentTarget || nativeOverlayOpen()) return
  close()
}

const closing = (dialog: HTMLDialogElement): void => {
  if (typeof dialog.requestClose === "function") return dialog.requestClose()
  const ev = typeof Event === "function" ? new Event("cancel", { cancelable: true }) : null
  if (!ev || dialog.dispatchEvent(ev)) dialog.close?.()
}

export function inFront(): Front | null {
  const popover = [...document.querySelectorAll<HTMLElement>("[popover]:popover-open")].at(-1)
  if (popover) return { what: popover, close: () => popover.hidePopover?.() }
  const dialog = [...document.querySelectorAll<HTMLDialogElement>("dialog[open]")].at(-1)
  if (dialog) return { what: dialog, close: () => closing(dialog) }
  const menu = openMenu.get()
  if (menu) return { what: menu, close: () => openMenu.set(null) }
  const top = topLayer()
  const first = asks.at(-1)
  if (first && first.over === top) return { what: first, close: first.ask }
  return top && (top.modal || !dialogOpen()) ? { what: top, shows: top.shows(), close: top.close } : null
}

function escapeTop(e: KeyboardEvent) {
  if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || e.keyCode === 229 || nativeOverlayOpen()) return
  const top = topLayer()
  if (!top) return
  if (!top.modal && dialogOpen()) return
  e.preventDefault()
  top.close()
}

export function pushLayer(close: () => void, modal = false, shows: Layer["shows"] = () => undefined): () => void {
  const layer: Layer = { close, modal, shows }
  layers.push(layer)
  if (layers.length === 1) window.addEventListener("keydown", escapeTop)
  return () => {
    const at = layers.indexOf(layer)
    if (at >= 0) layers.splice(at, 1)
    if (!layers.length) window.removeEventListener("keydown", escapeTop)
  }
}

export function shouldDismissTarget(target: EventTarget | null, root: HTMLElement | null, ignore?: string): boolean {
  const el = elementOf(target)
  if (!root || !el) return false
  if (root.contains(el)) return false
  if (root.id && el.closest(`[aria-controls="${escapeId(root.id)}"]`)) return false
  if (ignore && el.closest(ignore)) return false
  if (el.closest(FLOATING_OVERLAY)) return false
  return true
}

export function useAskFirst(changed: boolean, ask: () => void) {
  const onAsk = useEffectEvent(ask)
  useEffect(() => {
    if (!changed) return
    const mine = { ask: () => onAsk(), over: topLayer() }
    asks.push(mine)
    return () => void asks.splice(asks.indexOf(mine), 1)
  }, [changed])
}

export function useEscape(open: boolean, close: () => void, options?: { modal?: boolean; shows?: string }) {
  const modal = !!options?.modal
  const onClose = useEffectEvent(close)
  const shows = useEffectEvent(() => options?.shows)
  useEffect(() => {
    if (!open) return
    return pushLayer(
      () => onClose(),
      modal,
      () => shows()
    )
  }, [open, modal])
}

export function useDismiss(open: boolean, close: () => void, root: RefObject<HTMLElement | null>, { ignore, shows }: { ignore?: string; shows?: string } = {}) {
  useEscape(open, close, shows === undefined ? {} : { shows })
  const onClose = useEffectEvent(close)
  useEffect(() => {
    if (!open) return
    const down = (e: PointerEvent) => {
      if (shouldDismissTarget(e.target, root.current, ignore)) onClose()
    }
    window.addEventListener("pointerdown", down)
    return () => window.removeEventListener("pointerdown", down)
  }, [open, root, ignore])
}
