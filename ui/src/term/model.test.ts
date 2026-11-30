import { describe, expect, test } from "bun:test"
import type { TermFrame } from "@kiwi/core/term-frame.ts"
import { meant, type KeyLike } from "./keys.ts"
import { applyFrame, emptyState, textBetween } from "./model.ts"

const frame = (over: Partial<TermFrame>): TermFrame => ({ cols: 6, rows: 3, full: true, fg: 0xffffff, bg: 0, cursor: null, mouse: false, lines: [], ...over })

describe("the panel's copy of the screen", () => {
  test("a full frame draws every row; a diff only the rows it carries and the ones the cursor left and reached", () => {
    let { state, changed } = applyFrame(emptyState(), frame({ lines: [{ y: 0, spans: [[null, null, 0, "hi"]] }], cursor: { x: 2, y: 0, style: "block", blinking: false } }))
    expect(changed).toBe("all")
    expect(state.lines.map((l) => l.cells.join(""))).toEqual(["hi    ", "      ", "      "])
    ;({ state, changed } = applyFrame(state, frame({ full: false, lines: [{ y: 2, spans: [[null, 1, 0, "end"]] }], cursor: { x: 3, y: 2, style: "bar", blinking: true } })))
    expect(changed).toEqual(new Set([2, 0]))
    expect(state.lines[0]!.cells.join("")).toBe("hi    ")
    expect(state.lines[2]!.styles[0]!.bg).toBe(1)
    expect(state.cursor).toMatchObject({ x: 3, y: 2, style: "bar" })
  })

  test("a new size redraws everything, and the title and mouse flag follow the latest frame", () => {
    const a = applyFrame(emptyState(), frame({ title: "vim", mouse: true })).state
    const b = applyFrame(a, frame({ full: false, cols: 8, lines: [{ y: 1, spans: [[null, null, 0, "x"]] }] }))
    expect(b.changed).toBe("all")
    expect(b.state.lines[0]!.cells).toHaveLength(8)
    expect([b.state.title, b.state.mouse]).toEqual(["vim", false])
  })

  test("a wide cell keeps its columns: the one it covers is empty, and copying reads it once", () => {
    const { state } = applyFrame(
      emptyState(),
      frame({
        lines: [
          { y: 0, spans: [[null, null, 0, ["中", "", "a"]]] },
          { y: 1, spans: [[null, null, 0, "line two"]] },
        ],
        cols: 8,
      })
    )
    expect(state.lines[0]!.cells.slice(0, 3)).toEqual(["中", "", "a"])
    expect(textBetween(state, { x: 0, y: 0 }, { x: 3, y: 1 })).toBe("中a\nline")
    expect(textBetween(state, { x: 3, y: 1 }, { x: 0, y: 0 })).toBe("中a\nline")
  })
})

const key = (over: Partial<KeyLike>): KeyLike => ({ code: "KeyA", key: "a", shiftKey: false, ctrlKey: false, altKey: false, metaKey: false, repeat: false, isComposing: false, ...over })

describe("what a key in the panel is for", () => {
  test("typing, arrows and control keys go to the program, with what they typed", () => {
    expect(meant(key({}), true)).toEqual({ to: "program", key: { code: "KeyA", text: "a", shift: false, ctrl: false, alt: false, meta: false, action: "press" } })
    expect(meant(key({ code: "ArrowUp", key: "ArrowUp" }), true)).toMatchObject({ to: "program", key: { code: "ArrowUp" } })
    expect(meant(key({ code: "KeyC", key: "c", ctrlKey: true }), true)).toMatchObject({ to: "program", key: { code: "KeyC", ctrl: true } })
    expect(meant(key({ code: "Enter", key: "Enter", repeat: true }), false)).toMatchObject({ to: "program", key: { code: "Enter", action: "repeat" } })
  })

  test("on a Mac, ⌘C copies, ⌘V pastes and every other ⌘ key stays the app's", () => {
    expect(meant(key({ code: "KeyC", key: "c", metaKey: true }), true)).toEqual({ to: "copy" })
    expect(meant(key({ code: "KeyV", key: "v", metaKey: true }), true)).toEqual({ to: "paste" })
    expect(meant(key({ code: "KeyW", key: "w", metaKey: true }), true)).toEqual({ to: "app" })
  })

  test("elsewhere, Ctrl+Shift+C and V copy and paste, and plain Ctrl+C still interrupts", () => {
    expect(meant(key({ code: "KeyC", key: "C", ctrlKey: true, shiftKey: true }), false)).toEqual({ to: "copy" })
    expect(meant(key({ code: "KeyV", key: "V", ctrlKey: true, shiftKey: true }), false)).toEqual({ to: "paste" })
    expect(meant(key({ code: "KeyC", key: "c", ctrlKey: true }), false)).toMatchObject({ to: "program" })
  })

  test("modifiers alone and keys an IME is still composing go nowhere", () => {
    expect(meant(key({ code: "ShiftLeft", key: "Shift", shiftKey: true }), true)).toEqual({ to: "app" })
    expect(meant(key({ isComposing: true }), true)).toEqual({ to: "ime" })
    expect(meant(key({ key: "Process" }), true)).toEqual({ to: "ime" })
    expect(meant(key({ code: "KeyE", key: "Dead", altKey: true }), true)).toMatchObject({ to: "program", key: { code: "KeyE", alt: true } })
  })
})
