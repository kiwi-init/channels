import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"

const tokens = readFileSync(join(import.meta.dir, "tokens.css"), "utf8")
const v2 = readFileSync(join(import.meta.dir, "v2.css"), "utf8")
const block = tokens.slice(tokens.indexOf(':root[data-ui="v2"] {'), tokens.indexOf("}", tokens.indexOf(':root[data-ui="v2"] {')))

describe("v2 takes its colours from the warm ivory and slate palette", () => {
  test("every ground and ink is a light/dark pair: #fff by day, #131313 by night", () => {
    const pairs: Record<string, string> = {
      ground: "rgb(255 255 255), rgb(19 19 19)",
      ink: "rgb(20 20 19), rgb(250 249 245)",
      muted: "rgb(115 114 108), rgb(194 192 182)",
      faint: "rgb(176 174 165), rgb(107 106 101)",
      hairline: "rgb(232 230 220), rgb(50 50 48)",
      "live-grey": "rgb(237 235 227), rgb(40 40 39)",
      "hover-grey": "rgb(243 241 234), rgb(31 31 30)",
    }
    for (const [name, value] of Object.entries(pairs)) expect(block).toContain(`--${name}: light-dark(${value});`)
    expect(block).toContain("--frame: var(--ground);")
  })

  test("the only accents are safe, unsafe and clay, and needs-you is unsafe", () => {
    for (const [, name, value] of block.matchAll(/--([\w-]+): ([^;]+);/g)) {
      const accent = [...value!.matchAll(/rgb\(([\d.]+) ([\d.]+) ([\d.]+)/g)].some(([, r, , b]) => Number(r) - Number(b) > 12)
      if (accent) expect(["safe", "unsafe", "clay"]).toContain(name)
    }
    expect(block).toContain("--decide: var(--unsafe);")
  })

  test("Increase contrast gives the live item an ink fill and a firm edge, and only then", () => {
    expect(block).toContain("--live-edge: none;")
    const more = tokens.slice(tokens.indexOf("@media (prefers-contrast: more)"))
    expect(more).toContain("--live-edge: inset 0 0 0 1.5px color-mix(in srgb, var(--ink) 85%, transparent);")
    expect(more).toContain("--wash-2: color-mix(in srgb, var(--ink) 8%, transparent);")
    expect(more).toContain("--ink-3: color-mix(in srgb, var(--ink) 70%, transparent);")
    expect(more).toContain("--faint: color-mix(in srgb, var(--ink) 45%, var(--ground));")
    for (const live of [".v2-rail-row.is-current", ".v2-palette-row.is-on", ".v2-sheet-row.is-on", ".v2-glyph-btn.is-active"]) {
      const rule = v2.slice(v2.indexOf(live + " {"), v2.indexOf("}", v2.indexOf(live + " {")))
      expect([live, rule.includes("var(--live-edge)")]).toEqual([live, true])
    }
  })

  test("the shell is one ground with no card edge, and what floats is filled with the ground", () => {
    expect(block).toContain("--shadow-card: 0 0 0 1px var(--card-edge), 0 1px 12px rgb(0 0 0 / 0.07);")
    expect(block).toContain("--card-edge: light-dark(color-mix(in srgb, var(--ink) 8%, transparent), transparent);")
    expect(block).toMatch(/--shadow-pop: var\(--shadow-card\)(, [^;]*light-dark\(transparent, rgb\(0 0 0 \/ 0\.\d+\)\))+;/)
    expect(v2).toMatch(/\.v2 \{[^}]*background: var\(--ground\);/)
    expect(v2).toMatch(/\.v2-main,\n\.v2-home \{[^}]*background: var\(--ground\);[^}]*box-shadow: none;/)
    for (const floating of [".v2-popover", ".v2-palette", ".v2-sheet", ".v2-new"]) {
      const rule = v2.slice(v2.indexOf("\n" + floating + " {"), v2.indexOf("}", v2.indexOf("\n" + floating + " {")))
      expect([floating, rule.includes("background: var(--ground);")]).toEqual([floating, true])
    }
  })

  test("motion: quick and turn ease out in 0.14s, the springs settle, a hot Mac gets 0.16s", () => {
    expect(block).toContain("--quick: 0.14s ease-out;")
    expect(block).toMatch(/--glide: 0\.4\ds\s+linear\(/)
    expect(block).toMatch(/--settle: 0\.4\ds\s+linear\(/)
    expect(tokens).toMatch(/:root\[data-ui="v2"\]\[data-power="low"\] \{\s*--glide: 0\.16s ease-out;\s*--settle: 0\.16s ease-out;/)
    expect(v2).not.toContain("var(--fast) var(--ease)")
    expect(v2).toContain("scale: var(--press);")
  })
})
