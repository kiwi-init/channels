import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"

const tokens = readFileSync(join(import.meta.dir, "tokens.css"), "utf8")
const v2 = readFileSync(join(import.meta.dir, "v2.css"), "utf8")
const block = tokens.slice(tokens.indexOf(':root[data-ui="v2"] {'), tokens.indexOf("}", tokens.indexOf(':root[data-ui="v2"] {')))
const pair = (name: string): [number, number] | null => {
  const m = new RegExp(`--${name}: light-dark\\(rgb\\(([\\d.]+) \\1 \\1\\), rgb\\(([\\d.]+) \\2 \\2\\)\\);`).exec(block)
  return m ? [Number(m[1]) / 255, Number(m[2]) / 255] : null
}

describe("v2 takes its colours from #371", () => {
  test("every grey is a light/dark pair of #371's white levels, and dark's shell is one #141414", () => {
    const levels: Record<string, [number, number]> = {
      ground: [1, 20 / 255],
      ink: [0.09, 0.93],
      muted: [0.55, 0.58],
      faint: [0.83, 0.32],
      hairline: [0.91, 0.2],
      "live-grey": [0.937, 0.175],
      "hover-grey": [0.965, 0.15],
      frame: [0.955, 20 / 255],
    }
    for (const [name, [light, dark]] of Object.entries(levels)) {
      const got = pair(name)
      expect([name, got?.[0].toFixed(3), got?.[1].toFixed(3)]).toEqual([name, light.toFixed(3), dark.toFixed(3)])
    }
  })

  test("the only colours that aren't grey are safe and unsafe, and needs-you is unsafe", () => {
    for (const [, name, value] of block.matchAll(/--([\w-]+): ([^;]+);/g)) {
      const coloured = [...value!.matchAll(/rgb\(([\d.]+) ([\d.]+) ([\d.]+)/g)].some(([, r, g, b]) => r !== g || g !== b)
      if (coloured) expect(["safe", "unsafe"]).toContain(name)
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

  test("the page is a card on the frame (edgeless in dark, where both are #141414), and what floats is filled with the ground", () => {
    expect(block).toContain("--shadow-card: 0 0 0 1px var(--card-edge), 0 1px 12px rgb(0 0 0 / 0.07);")
    expect(block).toContain("--card-edge: light-dark(color-mix(in srgb, var(--ink) 8%, transparent), transparent);")
    expect(block).toMatch(/--shadow-pop: var\(--shadow-card\)(, [^;]*light-dark\(transparent, rgb\(0 0 0 \/ 0\.\d+\)\))+;/)
    expect(v2).toMatch(/\.v2 \{[^}]*background: var\(--frame\);/)
    expect(v2).toMatch(/\.v2-main,\n\.v2-home \{[^}]*background: var\(--ground\);[^}]*box-shadow: var\(--shadow-card\);/)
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
