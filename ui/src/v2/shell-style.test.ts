import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"

const css = readFileSync(join(import.meta.dir, "../styles/v2.css"), "utf8")
const shell = readFileSync(join(import.meta.dir, "shell.tsx"), "utf8")
const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ selector: m[1]!, body: m[2]! }))
const hasRule = (selectorPart: string, prop: string): boolean => rules.some((r) => r.selector.includes(selectorPart) && r.body.includes(prop))

describe("v2 shell follows tokens.css, window chrome and design rules", () => {
  test("top bar drags the desktop window while its controls opt out, with macOS traffic-light clearance", () => {
    expect(hasRule(".v2-bar", "-webkit-app-region: drag")).toBe(true)
    expect(hasRule(".v2-bar button", "-webkit-app-region: no-drag")).toBe(true)
    expect(hasRule(':root[data-shell="mac"] .v2-bar', "padding-left:")).toBe(true)
  })

  test("no hardcoded hex colors, no backdrop blur, no uppercase heads, no undefined --s-panel", () => {
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
    expect(css).not.toMatch(/backdrop-filter:(?!\s*none;)/)
    expect(css).not.toContain("text-transform: uppercase")
    expect(css).not.toContain("--s-panel")
    expect(css).not.toContain("--f-accent")
  })

  test("floating window buttons sit in the bar, past its tools, so the bar never covers them", () => {
    expect(hasRule(':root[data-wm="floating"] .v2-bar', "var(--wm-w)")).toBe(true)
    expect(shell).not.toContain("createPortal")
    expect(shell).toMatch(/controls = floating \? <WindowControls/)
    expect(shell).toMatch(/<CrashedBar [^>]*(?:=>[^>]*)*end=\{controls\}/)
    expect(shell.match(/end=\{controls\}/g)).toHaveLength(2)
  })

  test("breakpoints follow the text size and nothing scrolls sideways", () => {
    expect(css).not.toMatch(/@media[^{]*\d+px/)
    expect(css).not.toMatch(/@media[^{]*width/)
    expect(css).toContain("container: v2 / inline-size")
    expect(css).toMatch(/@container v2 \(max-width: 67rem\)/)
    expect(shell).not.toContain("matchMedia")
    expect(css).not.toMatch(/overflow(-x)?:\s*(auto|scroll)\s+hidden/)
  })

  test("the last rule for a sheet's columns is the one for narrow windows, so none after it undoes the single column (#3718)", () => {
    const columns = rules.filter((r) => /(^|[\s,}])\.v2-sheet\s*$/.test(r.selector) && r.body.includes("grid-template-columns"))
    expect(columns.map((r) => /grid-template-columns: ([^;]+);/.exec(r.body)?.[1])).toEqual(["15rem minmax(0, 1fr)", "minmax(0, 1fr)"])
  })

  test("the Instructions button keeps its words, and in a narrow window the note goes under the heading (#3726)", () => {
    const body = (selector: string) => rules.filter((r) => r.selector.trim().split("\n").at(-1)?.trim() === selector).map((r) => r.body)
    expect(body(".v2-ov-instr-head .v2-rail-act").join()).toContain("flex: none")
    expect(body(".v2-ov-instr-head .v2-ov-quiet").at(-1)).toMatch(/flex-basis: 100%;\s*order: 1;/)
    expect(css).toMatch(/@container v2 \(max-width: 56rem\) \{\s*\.v2-ov-grid \{[^}]*\}\s*\.v2-ov-instr-head \{\s*flex-wrap: wrap;/)
  })

  test("reduced motion honors both OS preference and Settings data-motion attribute", () => {
    expect(css).toContain("prefers-reduced-motion: reduce")
    expect(css).toContain(':root[data-motion="reduced"]')
  })
})
