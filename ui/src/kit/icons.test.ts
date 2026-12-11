import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { Icon, lookAgain } from "~/kit/icons"
import { LOGOS } from "~/kit/logos"
import { glyphOfSvg } from "~/kit/phosphor"
import { harnessOf } from "~/live/map"

const ASSETS = join(import.meta.dir, "../../../assets/harness")

const ruleOf = (tag: string, inherited: string) => / fill-rule="(\w+)"/.exec(tag)?.[1] ?? inherited

const OUTLINED = new Set(["antigravity.svg"])

const assetPaths = (file: string) => {
  const svg = readFileSync(join(ASSETS, file), "utf8")
  const inherited = ruleOf(/<svg[^>]*>/.exec(svg)?.[0] ?? "", "nonzero")
  const paths = [...svg.matchAll(/<path[^>]*>/g)].map(([tag]) => {
    const transform = / transform="([^"]*)"/.exec(tag)?.[1]
    const opacity = / opacity="([^"]*)"/.exec(tag)?.[1]
    return { d: / d="([^"]*)"/.exec(tag)?.[1], rule: ruleOf(tag, inherited), ...(transform ? { transform } : {}), ...(opacity ? { opacity: Number(opacity) } : {}) }
  })
  return paths.filter((p, i) => paths.findIndex((q) => JSON.stringify(q) === JSON.stringify(p)) === i)
}

describe("each harness an agent runs shows its own mark", () => {
  const files = readdirSync(ASSETS).filter((f) => f.endsWith(".svg"))

  test("every harness with a logo in assets/harness has one in the app, not a letter", () => {
    expect(files.length).toBeGreaterThan(9)
    for (const file of files) {
      const harness = harnessOf(file.replace(/\.svg$/, ""))
      expect([file, harness !== undefined && harness !== "other" && !!LOGOS[harness]]).toEqual([file, true])
    }
  })

  test("the marks are the shapes in assets/harness, drawn in one color, a shape painted in several layers once", () => {
    for (const file of files.filter((f) => f !== "codex.svg" && !OUTLINED.has(f))) {
      const harness = harnessOf(file.replace(/\.svg$/, ""))
      expect([file, harness ? LOGOS[harness] : undefined]).toEqual([file, assetPaths(file)])
    }
  })

  test("a logo painted in its own colours is drawn as its outline, in one colour", () => {
    for (const file of OUTLINED) {
      const harness = harnessOf(file.replace(/\.svg$/, ""))
      expect([file, harness ? LOGOS[harness]?.map((p) => p.d) : undefined]).toEqual([file, [assetPaths(file)[0]?.d]])
    }
  })

  test("a card's harness keeps its identity, whichever name the card uses", () => {
    expect(harnessOf("kimi")).toBe("kimi")
    expect(harnessOf("kimi-code")).toBe("kimi")
    expect(harnessOf("mimo")).toBe("mimo")
    expect(harnessOf("minimax-code")).toBe("mcode")
    expect(harnessOf("mcode")).toBe("mcode")
    expect(harnessOf("grokbot")).toBe("grok-bot")
    expect(harnessOf("zcode")).toBe("zcode")
    expect(harnessOf("agy")).toBe("agy")
    expect(harnessOf("antigravity")).toBe("agy")
    expect(harnessOf("something-new")).toBe("other")
    expect(harnessOf(undefined)).toBeUndefined()
  })
})

const looking = (search: string, run: () => void): void => {
  const was = (globalThis as { location?: unknown }).location
  Object.assign(globalThis, { location: { search } })
  lookAgain()
  try {
    run()
  } finally {
    Object.assign(globalThis, { location: was })
    ;(globalThis as { localStorage?: Storage }).localStorage?.removeItem("kiwi:v2")
    lookAgain()
  }
}

test("v1 draws the Hugeicons it had before v2", () => {
  looking("?v2=0", () => {
    const drawn = renderToStaticMarkup(createElement(Icon, { name: "search" }))
    expect(drawn).toContain('viewBox="0 0 24 24"')
    expect(drawn).toContain('stroke-width="1.8"')
  })
})

test("v2's icons are Phosphor's light weight, drawn as Phosphor draws them", () =>
  looking("?v2=1", () => {
    const light = join(import.meta.dir, "../../node_modules/@phosphor-icons/core/assets/light")
    const drawn = renderToStaticMarkup(createElement(Icon, { name: "search" }))
    expect(drawn).toContain('viewBox="0 0 256 256"')
    expect(drawn).toContain(`d="${glyphOfSvg(readFileSync(join(light, "magnifying-glass-light.svg"), "utf8")).d}"`)
    expect(renderToStaticMarkup(createElement(Icon, { name: "panel" }))).toContain('transform="matrix(-1 0 0 1 256 0)"')
  }))
