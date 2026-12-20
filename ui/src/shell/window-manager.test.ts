import { describe, expect, test } from "bun:test"
import { markWindowManager } from "~/shell/window-manager"

const page = (): { dataset: DOMStringMap } => ({ dataset: {} })

describe("the window manager mark a desktop host passes in the page's address (#3317)", () => {
  test("a floating window manager marks the page, so the bar draws its own window controls", () => {
    const p = page()
    markWindowManager("?v2=1&wm=floating", p)
    expect(p.dataset["wm"]).toBe("floating")
  })

  test("a tiling window manager marks the page, which draws no controls", () => {
    const p = page()
    markWindowManager("?v2=0&wm=tiling", p)
    expect(p.dataset["wm"]).toBe("tiling")
  })

  test("no mark, or one the page doesn't know, leaves the page as it was", () => {
    const p = page()
    markWindowManager("?v2=1", p)
    markWindowManager("?wm=fancy", p)
    expect(p.dataset["wm"]).toBeUndefined()
  })
})
