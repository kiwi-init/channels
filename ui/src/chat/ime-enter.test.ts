import { expect, test } from "bun:test"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative } from "node:path"

import { composing } from "~/chat/send-keys"

const SRC = join(import.meta.dir, "..")
const LOOK_BACK = 25
// Not typed text: a ProseMirror menu (the editor holds keys while composing) and a focused link that Enter opens.
const NOT_TYPING = new Set(["chat/doc/editor.tsx", "chat/markdown.tsx"])

const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) return name === "demo" ? [] : files(full)
    return name.endsWith(".tsx") && !name.includes(".test.") ? [full] : []
  })

test("Enter that confirms a Japanese, Korean or Chinese word never also commits the field", () => {
  const unguarded: string[] = []
  for (const file of files(SRC)) {
    const name = relative(SRC, file)
    if (NOT_TYPING.has(name)) continue
    const lines = readFileSync(file, "utf8").split("\n")
    lines.forEach((line, i) => {
      if (!/e\.key [!=]== "Enter"/.test(line) || /metaKey|ctrlKey|mod\(/.test(line)) return
      if (!/composing|isComposing/.test(lines.slice(Math.max(0, i - LOOK_BACK), i + 1).join("\n"))) unguarded.push(`${name}:${i + 1}`)
    })
  }
  expect(unguarded).toEqual([])
})

test("composing sees both the browser flag and the legacy 229 keyCode", () => {
  const key = (isComposing: boolean, keyCode: number) => ({ key: "Enter", shiftKey: false, altKey: false, metaKey: false, ctrlKey: false, keyCode, nativeEvent: { isComposing } })
  expect(composing(key(true, 13))).toBe(true)
  expect(composing(key(false, 229))).toBe(true)
  expect(composing(key(false, 13))).toBe(false)
})

test("every typing surface uses the shared composing guard", () => {
  for (const name of ["chat/changes.tsx", "chat/search-box.tsx", "chat/question-card.tsx", "v2/specs-page.tsx", "specs/doc.tsx"]) {
    const source = readFileSync(join(SRC, name), "utf8")
    expect(source).toContain("composing(e)")
    expect(source).not.toContain("nativeEvent.isComposing")
  }
})
