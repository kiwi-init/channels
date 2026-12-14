export interface Grab {
  preventDefault(): void
  pointerId: number
  currentTarget: EventTarget | null
}

interface Grip {
  setPointerCapture(id: number): void
  focus?(options?: FocusOptions): void
  tabIndex?: number
}

interface Page {
  addEventListener(type: string, fn: (e: Event) => void, capture: boolean): void
  removeEventListener(type: string, fn: (e: Event) => void, capture: boolean): void
}

const ENDS = [
  ["pointerup", true],
  ["pointercancel", true],
  ["blur", false],
] as const

export function holdStill(e: Grab, page: Page = window): void {
  e.preventDefault()
  const grip = e.currentTarget as Grip | null
  grip?.setPointerCapture(e.pointerId)
  if (grip?.focus && (grip.tabIndex ?? -1) >= 0) grip.focus({ preventScroll: true })
  const block = (ev: Event) => ev.preventDefault()
  const end = () => {
    page.removeEventListener("selectstart", block, true)
    for (const [type, capture] of ENDS) page.removeEventListener(type, end, capture)
  }
  page.addEventListener("selectstart", block, true)
  for (const [type, capture] of ENDS) page.addEventListener(type, end, capture)
}
