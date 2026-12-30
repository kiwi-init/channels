import { afterEach, describe, expect, test } from "bun:test"

import { closeTopLayer, pushLayer, shouldDismissTarget } from "~/v2/dismiss"

type Listener = (e: KeyboardEvent) => void

const hadWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
const hadDocument = Object.getOwnPropertyDescriptor(globalThis, "document")

const cleanups: (() => void)[] = []

function setupDom(matching: Set<string> = new Set()) {
  const listeners = new Set<Listener>()
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    writable: true,
    value: {
      addEventListener(type: string, fn: Listener) {
        if (type === "keydown") listeners.add(fn)
      },
      removeEventListener(type: string, fn: Listener) {
        if (type === "keydown") listeners.delete(fn)
      },
    },
  })
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    writable: true,
    value: {
      querySelector(selector: string) {
        for (const part of selector.split(",").map((s) => s.trim())) {
          if (matching.has(part)) return {}
        }
        return null
      },
    },
  })
  const pressEscape = (extra: Partial<KeyboardEvent> = {}) => {
    let prevented = false
    const event = {
      key: "Escape",
      defaultPrevented: false,
      isComposing: false,
      preventDefault() {
        prevented = true
        this.defaultPrevented = true
      },
      ...extra,
    } as KeyboardEvent
    for (const fn of [...listeners]) fn(event)
    return prevented
  }
  return { listeners, pressEscape }
}

function track(dispose: () => void) {
  cleanups.push(dispose)
  return dispose
}

function fakeRoot(id: string, contained?: object): HTMLElement {
  return {
    id,
    contains: (node: unknown) => node === contained,
  } as unknown as HTMLElement
}

function fakeTarget(matched: string[]): Element {
  return {
    closest(selector: string) {
      const parts = selector.split(",").map((s) => s.trim())
      return parts.some((p) => matched.includes(p)) ? {} : null
    },
  } as unknown as Element
}

afterEach(() => {
  while (cleanups.length) cleanups.pop()?.()
  if (hadWindow) Object.defineProperty(globalThis, "window", hadWindow)
  else Reflect.deleteProperty(globalThis, "window")
  if (hadDocument) Object.defineProperty(globalThis, "document", hadDocument)
  else Reflect.deleteProperty(globalThis, "document")
})

describe("v2 layer Escape and closeTopLayer stack", () => {
  test("modal layers outrank non-modal layers and unwind in LIFO order", () => {
    const { pressEscape } = setupDom()
    const closed: string[] = []
    const dropDrawer = track(pushLayer(() => closed.push("drawer"), false))
    const dropSheet = track(pushLayer(() => closed.push("sheet"), true))
    const dropPopover = track(pushLayer(() => closed.push("popover"), false))
    const dropPalette = track(pushLayer(() => closed.push("palette"), true))

    expect(pressEscape()).toBe(true)
    expect(closed).toEqual(["palette"])
    dropPalette()

    expect(pressEscape()).toBe(true)
    expect(closed).toEqual(["palette", "sheet"])
    dropSheet()

    expect(pressEscape()).toBe(true)
    expect(closed).toEqual(["palette", "sheet", "popover"])
    dropPopover()

    expect(pressEscape()).toBe(true)
    expect(closed).toEqual(["palette", "sheet", "popover", "drawer"])
    dropDrawer()

    expect(pressEscape()).toBe(false)
  })

  test("native dialog or open popover suppresses Escape and closeTopLayer", () => {
    const matching = new Set<string>(["dialog[open]"])
    const { pressEscape } = setupDom(matching)
    const closed: string[] = []
    track(pushLayer(() => closed.push("sheet"), true))

    expect(pressEscape()).toBe(false)
    expect(closeTopLayer()).toBe(false)
    expect(closed).toEqual([])

    matching.clear()
    matching.add("[popover]:popover-open")
    expect(pressEscape()).toBe(false)
    expect(closeTopLayer()).toBe(false)
    expect(closed).toEqual([])

    matching.clear()
    expect(closeTopLayer()).toBe(true)
    expect(closed).toEqual(["sheet"])
  })

  test("non-modal Escape and closeTopLayer are suppressed while an aria-modal dialog is open", () => {
    const matching = new Set<string>(["[aria-modal='true']:not(dialog)"])
    const { pressEscape } = setupDom(matching)
    const closed: string[] = []
    track(pushLayer(() => closed.push("drawer"), false))

    expect(pressEscape()).toBe(false)
    expect(closeTopLayer()).toBe(false)
    expect(closed).toEqual([])

    matching.clear()
    expect(closeTopLayer()).toBe(true)
    expect(closed).toEqual(["drawer"])
  })
})

describe("shouldDismissTarget outside-click filtering", () => {
  test("ignores clicks inside floating overlays such as .rail-menu, .menu, .v2-scrim, .toasts, dialog, and open popovers", () => {
    const root = fakeRoot("v2-rail")
    for (const overlay of [".rail-menu", ".menu", ".v2-scrim", ".toasts", "dialog", "[popover]:popover-open"]) {
      expect(shouldDismissTarget(fakeTarget([overlay]), root)).toBe(false)
    }
    expect(shouldDismissTarget(fakeTarget([]), root)).toBe(true)
  })

  test("guards empty root.id before matching aria-controls and respects custom ignore selectors", () => {
    const blankRoot = fakeRoot("")
    expect(shouldDismissTarget(fakeTarget(['[aria-controls=""]']), blankRoot)).toBe(true)

    const namedRoot = fakeRoot("v2-rail")
    expect(shouldDismissTarget(fakeTarget(['[aria-controls="v2-rail"]']), namedRoot)).toBe(false)

    expect(shouldDismissTarget(fakeTarget(["[data-needs-opener]"]), blankRoot, "[data-needs-opener]")).toBe(false)

    const inside = fakeTarget([])
    expect(shouldDismissTarget(inside, fakeRoot("v2-rail", inside))).toBe(false)
  })
})
