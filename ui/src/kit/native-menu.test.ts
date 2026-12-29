import { describe, expect, test } from "bun:test"
import { nativeMenuAllowed, selectedOnPage, selectionAtPress } from "~/kit/native-menu"

const el = (inField: boolean) => ({ closest: (selector: string) => (inField && selector.includes("textarea") ? {} : null) })

describe("the browser's own right-click menu (#1002)", () => {
  test("stays off on the app's surface", () => {
    expect(nativeMenuAllowed(el(false), "")).toBe(false)
    expect(nativeMenuAllowed(null, "")).toBe(false)
    expect(nativeMenuAllowed(el(false), "   ")).toBe(false)
  })

  test("still opens in a text field or on selected text, for copy and paste", () => {
    expect(nativeMenuAllowed(el(true), "")).toBe(true)
    expect(nativeMenuAllowed(el(false), "some words")).toBe(true)
  })

  const line = { left: 100, right: 300, top: 50, bottom: 66 }
  const selection = (isCollapsed: boolean, text: string) => ({ isCollapsed, toString: () => text, getRangeAt: () => ({ getClientRects: () => [line, { ...line, right: 180, top: 72, bottom: 88 }] }) })

  test("a word selected in a text field doesn't keep a message's own menu away", () => {
    expect(selectedOnPage(selection(true, "a word in the field"))).toBe("")
    expect(selectedOnPage(null)).toBe("")
  })

  test("a press counts as on the selected text only where that text is", () => {
    const at = (clientX: number, clientY: number) => selectedOnPage(selection(false, "some words"), { clientX, clientY })
    expect(at(150, 60)).toBe("some words")
    expect(at(150, 69)).toBe("some words")
    expect(at(150, 80)).toBe("some words")
    expect(at(320, 60)).toBe("")
    expect(at(200, 80)).toBe("")
    expect(at(150, 400)).toBe("")
  })

  test("the menu key, which presses nowhere, takes what is selected", () => {
    expect(selectedOnPage(selection(false, "some words"))).toBe("some words")
  })

  test("the menu key forgets an earlier press, and takes what is selected now", () => {
    const heard: Partial<Record<string, (e: MouseEvent) => void>> = {}
    let now = selection(true, "")
    const selected = selectionAtPress({ getSelection: () => now as unknown as Selection, addEventListener: (type, fn) => void (heard[type] = fn) })
    const press = (button: number) => heard.mousedown?.({ button, clientX: 150, clientY: 60 } as MouseEvent)
    press(2)
    now = selection(false, "new words")
    expect(selected()).toBe("")
    heard.keydown?.({} as MouseEvent)
    expect(selected()).toBe("new words")
    press(2)
    now = selection(true, "")
    expect(selected()).toBe("new words")
    press(0)
    expect(selected()).toBe("")
  })
})
