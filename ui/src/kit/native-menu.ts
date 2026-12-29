const EDITABLE = "input, textarea, [contenteditable]:not([contenteditable='false'])"

type Closest = { closest: (selector: string) => unknown }

const hasClosest = (target: unknown): target is Closest => typeof (target as Partial<Closest> | null)?.closest === "function"

export function nativeMenuAllowed(target: unknown, selected: string): boolean {
  if (selected.trim()) return true
  return hasClosest(target) && !!target.closest(EDITABLE)
}

export function selectedOnPage(selection: Pick<Selection, "isCollapsed" | "toString"> | null): string {
  return selection && !selection.isCollapsed ? selection.toString() : ""
}

let pressed: string | null = null

if (typeof document !== "undefined")
  document.addEventListener(
    "mousedown",
    (e) => {
      if (e.button === 2) pressed = selectedOnPage(document.getSelection())
    },
    true
  )

export const selectedBeforePress = (doc: Document = document): string => pressed ?? selectedOnPage(doc.getSelection())

export function quietNativeMenu(doc: Document = document): void {
  doc.addEventListener("contextmenu", (e) => {
    if (!e.defaultPrevented && !nativeMenuAllowed(e.target, selectedBeforePress(doc))) e.preventDefault()
    pressed = null
  })
}
