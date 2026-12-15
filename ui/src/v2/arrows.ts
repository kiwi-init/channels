import type { KeyboardEvent } from "react"

export function arrowTarget(key: string, at: number, count: number): number | null {
  if (count === 0) return null
  if (key === "ArrowDown") return at < 0 ? 0 : Math.min(count - 1, at + 1)
  if (key === "ArrowUp") return at < 0 ? count - 1 : Math.max(0, at - 1)
  if (key === "Home") return 0
  if (key === "End") return count - 1
  return null
}

export function walkRows(selector: string) {
  return (e: KeyboardEvent<HTMLElement>) => {
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
    const rows = [...e.currentTarget.querySelectorAll<HTMLElement>(selector)]
    const next = arrowTarget(e.key, rows.indexOf(document.activeElement as HTMLElement), rows.length)
    if (next === null) return
    e.preventDefault()
    rows[next]?.focus()
  }
}

export function rankMove(e: Pick<KeyboardEvent, "key" | "altKey" | "ctrlKey" | "metaKey" | "shiftKey">, at: number, count: number): number | "lift" | null {
  if (e.ctrlKey || e.metaKey || e.shiftKey) return null
  if (!e.altKey) return e.key === "Delete" || e.key === "Backspace" ? "lift" : null
  const to = e.key === "ArrowUp" ? at - 1 : e.key === "ArrowDown" ? at + 1 : e.key === "Home" ? 0 : e.key === "End" ? count - 1 : at
  return to === at || to < 0 || to >= count ? null : to
}
