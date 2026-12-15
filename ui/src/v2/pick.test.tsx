import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { isWord } from "@kiwi/core/agent-start.ts"

const read = (name: string) => readFileSync(join(import.meta.dir, name), "utf8")

describe("v2 picks from its own menu, never a native select", () => {
  test("New project and the routing board have no <select>", () => {
    for (const file of ["new-project.tsx", "agents.tsx", "model-pick.tsx"]) expect([file, read(file).includes("<select")]).toEqual([file, false])
  })

  test("a typed model is one word, so gpt 5 isn't split into a model and an effort", () => {
    expect(["gpt-5", "claude-opus-4-6", "openai/gpt-5.1", "kimi-k3"].every(isWord)).toBe(true)
    expect(["gpt 5", "", "-x", "a;b"].some(isWord)).toBe(false)
    expect(read("model-pick.tsx")).toContain("isWord(model)")
  })

  test("only the primary button drags the effort slider, so a right-click can't change effort", () => {
    const src = read("model-pick.tsx")
    const down = src.slice(src.indexOf("onPointerDown"), src.indexOf("holdStill(e)", src.indexOf("onPointerDown")))
    expect(down).toContain("e.button !== 0")
  })
})
