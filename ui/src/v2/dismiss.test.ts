import { afterEach, describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"

import { closeAsked, onCloseFront } from "~/kit/commands"
import { openMenu } from "~/kit/menu-open"
import { navigate, startNav } from "~/nav"
import { inFront, pushLayer, scrimDismiss, shouldDismissTarget } from "~/v2/dismiss"
import { pushTrap } from "~/v2/trap"

type AnyListener = (e: Event) => void

const hadWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
const hadDocument = Object.getOwnPropertyDescriptor(globalThis, "document")
const hadGetComputedStyle = Object.getOwnPropertyDescriptor(globalThis, "getComputedStyle")

const cleanups: (() => void)[] = []

interface FakeEl {
  id: string
  isConnected: boolean
  tabIndex?: number
  attrs: Map<string, string>
  children: FakeEl[]
  parent: FakeEl | null
  visible: boolean
  inert: boolean
  matchesSet: Set<string>
  contains: (node: unknown) => boolean
  closest: (selector: string) => FakeEl | null
  querySelector: (selector: string) => FakeEl | null
  querySelectorAll: (selector: string) => FakeEl[]
  getClientRects: () => { length: number }
  hasAttribute: (name: string) => boolean
  setAttribute: (name: string, value: string) => void
  focus: (opts?: FocusOptions) => void
  hidePopover?: () => void
  requestClose?: () => void
  close?: () => void
  dispatchEvent: (ev: Event) => boolean
}

function makeDom() {
  const winCapture = new Map<string, Set<AnyListener>>()
  const winBubble = new Map<string, Set<AnyListener>>()
  const docCapture = new Map<string, Set<AnyListener>>()
  const docBubble = new Map<string, Set<AnyListener>>()

  const add = (map: Map<string, Set<AnyListener>>, type: string, fn: AnyListener) => {
    let set = map.get(type)
    if (!set) {
      set = new Set()
      map.set(type, set)
    }
    set.add(fn)
  }
  const remove = (map: Map<string, Set<AnyListener>>, type: string, fn: AnyListener) => {
    map.get(type)?.delete(fn)
  }

  const allNodes: FakeEl[] = []
  const body = createEl(["body"], "")
  const docEl = createEl(["html"], "")
  let active: FakeEl | null = body

  function matchesOne(el: FakeEl, selector: string): boolean {
    for (const part of selector.split(",").map((s) => s.trim())) {
      if (el.matchesSet.has(part)) return true
      if (part === "[inert]" && el.inert) return true
      if (part === "[autofocus]" && el.attrs.has("autofocus")) return true
      if (part.startsWith("[aria-controls=") && el.matchesSet.has(part)) return true
    }
    return false
  }

  function walk(root: FakeEl, selector: string, out: FakeEl[]) {
    for (const child of root.children) {
      if (matchesOne(child, selector)) out.push(child)
      walk(child, selector, out)
    }
  }

  function createEl(tokens: string[], id = "", opts: { visible?: boolean; inert?: boolean; autofocus?: boolean; connected?: boolean } = {}): FakeEl {
    const attrs = new Map<string, string>()
    if (opts.autofocus) attrs.set("autofocus", "")
    const el: FakeEl = {
      id,
      isConnected: opts.connected ?? true,
      attrs,
      children: [],
      parent: null,
      visible: opts.visible ?? true,
      inert: opts.inert ?? false,
      matchesSet: new Set(tokens),
      contains(node: unknown): boolean {
        if (node === el) return true
        return el.children.some((c) => c.contains(node))
      },
      closest(selector: string): FakeEl | null {
        let cur: FakeEl | null = el
        while (cur) {
          if (matchesOne(cur, selector)) return cur
          cur = cur.parent
        }
        return null
      },
      querySelector(selector: string): FakeEl | null {
        return el.querySelectorAll(selector)[0] ?? null
      },
      querySelectorAll(selector: string): FakeEl[] {
        const out: FakeEl[] = []
        walk(el, selector, out)
        return out
      },
      getClientRects: () => ({ length: el.visible ? 1 : 0 }),
      hasAttribute: (name: string) => el.attrs.has(name),
      setAttribute: (name: string, value: string) => void el.attrs.set(name, value),
      focus() {
        active = el
      },
      dispatchEvent: () => true,
    }
    allNodes.push(el)
    return el
  }

  function append(parent: FakeEl, child: FakeEl): FakeEl {
    child.parent = parent
    parent.children.push(child)
    return child
  }

  const queryAll = (selector: string): FakeEl[] => allNodes.filter((n) => n.isConnected && matchesOne(n, selector))

  Object.defineProperty(globalThis, "window", {
    configurable: true,
    writable: true,
    value: {
      addEventListener(type: string, fn: AnyListener, capture = false) {
        add(capture ? winCapture : winBubble, type, fn)
      },
      removeEventListener(type: string, fn: AnyListener, capture = false) {
        remove(capture ? winCapture : winBubble, type, fn)
      },
    },
  })

  Object.defineProperty(globalThis, "document", {
    configurable: true,
    writable: true,
    value: {
      body,
      documentElement: docEl,
      get activeElement() {
        return active
      },
      set activeElement(v: FakeEl | null) {
        active = v
      },
      addEventListener(type: string, fn: AnyListener, capture = false) {
        add(capture ? docCapture : docBubble, type, fn)
      },
      removeEventListener(type: string, fn: AnyListener, capture = false) {
        remove(capture ? docCapture : docBubble, type, fn)
      },
      querySelector(selector: string) {
        return queryAll(selector)[0] ?? null
      },
      querySelectorAll(selector: string) {
        return queryAll(selector)
      },
    },
  })

  Object.defineProperty(globalThis, "getComputedStyle", {
    configurable: true,
    writable: true,
    value: (el: FakeEl) => ({ visibility: el.visible ? "visible" : "hidden" }),
  })

  function dispatch(type: string, extra: Record<string, unknown> = {}) {
    let stopped = false
    let prevented = false
    const ev = {
      type,
      defaultPrevented: false,
      isComposing: false,
      preventDefault() {
        prevented = true
        this.defaultPrevented = true
      },
      stopPropagation() {
        stopped = true
      },
      ...extra,
    } as unknown as Event

    for (const fn of [...(winCapture.get(type) ?? [])]) {
      fn(ev)
      if (stopped) return { prevented, stopped }
    }
    for (const fn of [...(docCapture.get(type) ?? [])]) {
      fn(ev)
      if (stopped) return { prevented, stopped }
    }
    for (const fn of [...(docBubble.get(type) ?? [])]) {
      fn(ev)
      if (stopped) return { prevented, stopped }
    }
    for (const fn of [...(winBubble.get(type) ?? [])]) {
      fn(ev)
      if (stopped) return { prevented, stopped }
    }
    return { prevented, stopped }
  }

  return {
    body,
    createEl,
    append,
    dispatch,
    getActive: () => active,
    setActive: (el: FakeEl | null) => {
      active = el
    },
  }
}

function track(dispose: () => void) {
  cleanups.push(dispose)
  return dispose
}

afterEach(() => {
  while (cleanups.length) cleanups.pop()?.()
  openMenu.set(null)
  if (hadWindow) Object.defineProperty(globalThis, "window", hadWindow)
  else Reflect.deleteProperty(globalThis, "window")
  if (hadDocument) Object.defineProperty(globalThis, "document", hadDocument)
  else Reflect.deleteProperty(globalThis, "document")
  if (hadGetComputedStyle) Object.defineProperty(globalThis, "getComputedStyle", hadGetComputedStyle)
  else Reflect.deleteProperty(globalThis, "getComputedStyle")
})

describe("v2 layer Escape and inFront stack", () => {
  test("modal layers outrank non-modal layers and unwind in LIFO order", () => {
    const dom = makeDom()
    const closed: string[] = []
    const dropDrawer = track(pushLayer(() => closed.push("drawer"), false))
    const dropSheet = track(pushLayer(() => closed.push("sheet"), true))
    const dropPopover = track(pushLayer(() => closed.push("popover"), false))
    const dropPalette = track(pushLayer(() => closed.push("palette"), true))

    expect(dom.dispatch("keydown", { key: "Escape" }).prevented).toBe(true)
    expect(closed).toEqual(["palette"])
    dropPalette()

    expect(dom.dispatch("keydown", { key: "Escape" }).prevented).toBe(true)
    expect(closed).toEqual(["palette", "sheet"])
    dropSheet()

    expect(dom.dispatch("keydown", { key: "Escape" }).prevented).toBe(true)
    expect(closed).toEqual(["palette", "sheet", "popover"])
    dropPopover()

    expect(dom.dispatch("keydown", { key: "Escape" }).prevented).toBe(true)
    expect(closed).toEqual(["palette", "sheet", "popover", "drawer"])
    dropDrawer()

    expect(dom.dispatch("keydown", { key: "Escape" }).prevented).toBe(false)
  })

  test("native dialog or open popover suppresses Escape while inFront closes them one layer at a time", () => {
    const dom = makeDom()
    const events: string[] = []

    const popover = dom.createEl(["[popover]:popover-open"])
    popover.hidePopover = () => {
      events.push("popover")
      popover.matchesSet.delete("[popover]:popover-open")
    }

    const dialog = dom.createEl(["dialog[open]"])
    dialog.requestClose = () => {
      events.push("dialog")
      dialog.matchesSet.delete("dialog[open]")
    }

    openMenu.set({ x: 0, y: 0, label: "menu", groups: [] })
    const dropSheet = track(
      pushLayer(() => {
        events.push("sheet")
        dropSheet()
      }, true)
    )
    const dropDrawer = track(
      pushLayer(() => {
        events.push("drawer")
        dropDrawer()
      }, false)
    )

    expect(dom.dispatch("keydown", { key: "Escape" }).prevented).toBe(false)
    expect(events).toEqual([])

    inFront()?.close()
    expect(events).toEqual(["popover"])

    expect(dom.dispatch("keydown", { key: "Escape" }).prevented).toBe(false)
    inFront()?.close()
    expect(events).toEqual(["popover", "dialog"])

    inFront()?.close()
    expect(openMenu.get()).toBeNull()

    inFront()?.close()
    expect(events).toEqual(["popover", "dialog", "sheet"])

    inFront()?.close()
    expect(events).toEqual(["popover", "dialog", "sheet", "drawer"])

    expect(inFront()).toBeNull()
  })

  test("inFront falls back to cancel event + close() when requestClose is absent", () => {
    const dom = makeDom()
    const events: string[] = []
    const dialog = dom.createEl(["dialog[open]"])
    dialog.dispatchEvent = (ev: Event) => {
      events.push(ev.type)
      return true
    }
    dialog.close = () => {
      events.push("close")
      dialog.matchesSet.delete("dialog[open]")
    }

    inFront()?.close()
    expect(events).toEqual(["cancel", "close"])
  })

  test("non-modal Escape and inFront are suppressed while an aria-modal dialog is open", () => {
    const dom = makeDom()
    const modal = dom.createEl(["[aria-modal='true']:not(dialog)"])
    const closed: string[] = []
    track(pushLayer(() => closed.push("drawer"), false))

    expect(dom.dispatch("keydown", { key: "Escape" }).prevented).toBe(false)
    expect(inFront()).toBeNull()
    expect(closed).toEqual([])

    modal.isConnected = false
    inFront()?.close()
    expect(closed).toEqual(["drawer"])
  })
})

describe("Close asks the app first, and the panel can show something else by then", () => {
  const during = async (...meanwhile: Parameters<typeof navigate>[1][]) => {
    makeDom()
    let nav = navigate(startNav("c"), { to: "task", task: 12 })
    const shut = () => void (nav = navigate(nav, { to: "panel", panel: null }))
    const column = () => pushLayer(shut, false, () => JSON.stringify([nav.channel, nav.panel]))
    let drop = column()
    track(() => drop())
    track(onCloseFront(() => inFront() ?? { what: "window", close: () => {} }))
    await closeAsked(1, async () => {
      for (const go of meanwhile) {
        const had = nav.panel
        nav = navigate(nav, go)
        if (had && !nav.panel) drop()
        else if (!had && nav.panel) drop = column()
      }
      return true
    })
    return nav.panel
  }

  test("another task in the same column stays, the task that was there closes", async () => {
    expect(await during({ to: "task", task: 14 })).toEqual({ kind: "task", task: 14 })
    expect(await during()).toBeNull()
  })

  test("the same task, closed and opened again meanwhile, stays", async () => {
    expect(await during({ to: "task", task: 12 }, { to: "task", task: 12 })).toEqual({ kind: "task", task: 12 })
  })

  test("the column says what it shows", () => {
    const shell = readFileSync(join(import.meta.dir, "shell.tsx"), "utf8")
    expect(shell).toContain("useDismiss(over, shut, root, { shows })\n  useEscape(!over, shut, { shows })")
  })
})

describe("outside pointerdown sequence owns only the topmost layer", () => {
  test("an outside press closes a capture-phase menu alone, and a second press closes the sidebar beneath", () => {
    const dom = makeDom()
    const sidebar = dom.createEl(["nav"], "v2-side")
    const menu = dom.createEl([".rail-menu"])
    const outside = dom.createEl(["main"])

    let menuOpen = true
    let sideOpen = true

    const menuAway = (e: Event) => {
      if (!menuOpen) return
      const target = (e as { target?: unknown }).target
      if (!menu.contains(target)) {
        e.stopPropagation()
        menuOpen = false
      }
    }
    const sideAway = (e: Event) => {
      if (!sideOpen) return
      const target = ((e as { target?: unknown }).target ?? null) as EventTarget | null
      if (shouldDismissTarget(target, sidebar as unknown as HTMLElement)) sideOpen = false
    }

    window.addEventListener("pointerdown", menuAway, true)
    window.addEventListener("pointerdown", sideAway)
    track(() => window.removeEventListener("pointerdown", menuAway, true))
    track(() => window.removeEventListener("pointerdown", sideAway))

    dom.dispatch("pointerdown", { target: outside })
    expect([menuOpen, sideOpen]).toEqual([false, true])

    dom.dispatch("pointerdown", { target: outside })
    expect([menuOpen, sideOpen]).toEqual([false, false])
  })

  test("scrimDismiss ignores backdrop press while a popover is open or draft is dirty, then closes on the next press", () => {
    const dom = makeDom()
    const scrim = dom.createEl([".v2-scrim"])
    const popover = dom.createEl(["[popover]:popover-open"])
    let closed = 0

    scrimDismiss({ target: scrim as unknown as EventTarget, currentTarget: scrim as unknown as EventTarget }, () => closed++)
    expect(closed).toBe(0)

    popover.matchesSet.delete("[popover]:popover-open")
    scrimDismiss({ target: scrim as unknown as EventTarget, currentTarget: scrim as unknown as EventTarget }, () => closed++, false)
    expect(closed).toBe(0)

    scrimDismiss({ target: scrim as unknown as EventTarget, currentTarget: scrim as unknown as EventTarget }, () => closed++, true)
    expect(closed).toBe(1)
  })

  test("shouldDismissTarget ignores floating overlays, guards empty root.id, and honors custom ignore selectors", () => {
    const dom = makeDom()
    const rail = dom.createEl(["aside"], "v2-rail")
    for (const overlay of [".rail-menu", ".menu", ".v2-scrim", ".toasts", "dialog", "[popover]:popover-open"]) {
      const target = dom.createEl([overlay])
      expect(shouldDismissTarget(target as unknown as EventTarget, rail as unknown as HTMLElement)).toBe(false)
    }

    const plain = dom.createEl(["div"])
    expect(shouldDismissTarget(plain as unknown as EventTarget, rail as unknown as HTMLElement)).toBe(true)

    const blankRoot = dom.createEl(["div"], "")
    const blankControl = dom.createEl(['[aria-controls=""]'])
    expect(shouldDismissTarget(blankControl as unknown as EventTarget, blankRoot as unknown as HTMLElement)).toBe(true)

    const railControl = dom.createEl(['[aria-controls="v2-rail"]'])
    expect(shouldDismissTarget(railControl as unknown as EventTarget, rail as unknown as HTMLElement)).toBe(false)

    const opener = dom.createEl(["[data-needs-opener]"])
    expect(shouldDismissTarget(opener as unknown as EventTarget, blankRoot as unknown as HTMLElement, "[data-needs-opener]")).toBe(false)
  })
})

describe("modal focus trap reaches toasts above a sheet and falls back cleanly on unmount", () => {
  test("Tab and Shift+Tab step across the sheet and visible .toasts controls without leaking to background", () => {
    const dom = makeDom()
    const sheet = dom.createEl(["div"])
    const firstBtn = dom.append(sheet, dom.createEl(["button:not([disabled])"]))
    const lastBtn = dom.append(sheet, dom.createEl(["button:not([disabled])"]))
    const toasts = dom.createEl([".toasts"])
    const copyBtn = dom.append(toasts, dom.createEl(["button:not([disabled])"]))
    const dismissBtn = dom.append(toasts, dom.createEl(["button:not([disabled])"]))

    openMenu.set({ x: 0, y: 0, label: "menu", groups: [] })
    track(pushTrap({ current: sheet as unknown as HTMLElement }, null))
    expect(openMenu.get()).toBeNull()

    dom.setActive(lastBtn)
    const toToast = dom.dispatch("keydown", { key: "Tab", shiftKey: false })
    expect(toToast.prevented).toBe(true)
    expect(dom.getActive()).toBe(copyBtn)

    dom.setActive(dismissBtn)
    const wrapStart = dom.dispatch("keydown", { key: "Tab", shiftKey: false })
    expect(wrapStart.prevented).toBe(true)
    expect(dom.getActive()).toBe(firstBtn)

    dom.setActive(copyBtn)
    const backToSheet = dom.dispatch("keydown", { key: "Tab", shiftKey: true })
    expect(backToSheet.prevented).toBe(true)
    expect(dom.getActive()).toBe(lastBtn)

    dom.setActive(firstBtn)
    const wrapEnd = dom.dispatch("keydown", { key: "Tab", shiftKey: true })
    expect(wrapEnd.prevented).toBe(true)
    expect(dom.getActive()).toBe(dismissBtn)
  })

  test("unmounting a trap when the opener is gone falls back to a visible control in .v2-bar or main", () => {
    const dom = makeDom()
    const bar = dom.createEl([".v2-bar"])
    const barBtn = dom.append(bar, dom.createEl(["button:not([disabled])"]))
    const goneOpener = dom.createEl(["button:not([disabled])"], "", { connected: false })
    const sheet = dom.createEl(["div"])
    const insideBtn = dom.append(sheet, dom.createEl(["button:not([disabled])"]))

    const drop = pushTrap({ current: sheet as unknown as HTMLElement }, goneOpener as unknown as HTMLElement)
    dom.setActive(insideBtn)
    drop()
    expect(dom.getActive()).toBe(barBtn)
  })

  test("unmounting a trap does not steal focus when focus already moved outside the sheet", () => {
    const dom = makeDom()
    const opener = dom.createEl(["button:not([disabled])"])
    const composer = dom.createEl(["textarea:not([disabled])"])
    const sheet = dom.createEl(["div"])

    const drop = pushTrap({ current: sheet as unknown as HTMLElement }, opener as unknown as HTMLElement)
    dom.setActive(composer)
    drop()
    expect(dom.getActive()).toBe(composer)
  })
})

describe("keyboard and menu guards stay wired in source", () => {
  test("context-menu stops propagation on outside pointerdown and Cmd+K yields to native dialog[open]", () => {
    const menuSrc = readFileSync(join(import.meta.dir, "../kit/context-menu.tsx"), "utf8")
    const rootSrc = readFileSync(join(import.meta.dir, "../shell/root.tsx"), "utf8")
    const shellSrc = readFileSync(join(import.meta.dir, "shell.tsx"), "utf8")
    expect(menuSrc).toContain("e.stopPropagation()\n        leave(true)")
    expect(rootSrc).toContain('document.querySelector("dialog[open]")')
    expect(shellSrc).toContain('document.querySelector("dialog[open]")')
  })
})
