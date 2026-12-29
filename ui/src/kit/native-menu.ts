const EDITABLE = "input, textarea, [contenteditable]:not([contenteditable='false'])"

type Closest = { closest: (selector: string) => unknown }

const hasClosest = (target: unknown): target is Closest => typeof (target as Partial<Closest> | null)?.closest === "function"

export function nativeMenuAllowed(target: unknown, selected: string): boolean {
  if (selected.trim()) return true
  return hasClosest(target) && !!target.closest(EDITABLE)
}

type Box = Pick<DOMRect, "left" | "right" | "top" | "bottom">
type Selected = Pick<Selection, "isCollapsed" | "toString"> & { getRangeAt: (index: number) => { getClientRects: () => Iterable<Box> } }

const LINE_GAP = 4

export function selectedOnPage(selection: Selected | null, press?: { clientX: number; clientY: number }): string {
  if (!selection || selection.isCollapsed) return ""
  if (!press) return selection.toString()
  const { clientX: x, clientY: y } = press
  const hit = [...selection.getRangeAt(0).getClientRects()].some((b) => x >= b.left && x <= b.right && y >= b.top - LINE_GAP && y <= b.bottom + LINE_GAP)
  return hit ? selection.toString() : ""
}

type Page = Pick<Document, "getSelection"> & { addEventListener: (type: "mousedown" | "keydown", heard: (e: MouseEvent) => void, capture: true) => void }

export function selectionAtPress(page: Page): () => string {
  let pressed: string | null = null
  page.addEventListener("mousedown", (e) => void (pressed = e.button === 2 ? selectedOnPage(page.getSelection(), e) : null), true)
  page.addEventListener("keydown", () => void (pressed = null), true)
  return () => pressed ?? selectedOnPage(page.getSelection())
}

export const selectedBeforePress: () => string = typeof document === "undefined" ? () => "" : selectionAtPress(document)

export function quietNativeMenu(doc: Document = document): void {
  doc.addEventListener("contextmenu", (e) => {
    if (!e.defaultPrevented && !nativeMenuAllowed(e.target, selectedBeforePress())) e.preventDefault()
  })
}
