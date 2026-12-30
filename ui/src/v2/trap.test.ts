import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"

const read = (name: string) => readFileSync(join(import.meta.dir, name), "utf8")

describe("v2's sheets keep the keyboard inside", () => {
  test("all five v2 sheets trap focus, mark aria-modal, and route Escape through the modal layer stack", () => {
    for (const [file, mark] of [
      ["palette.tsx", "v2-palette"],
      ["settings.tsx", "v2-sheet"],
      ["channel-sheet.tsx", "v2-sheet"],
      ["new-project.tsx", "v2-new"],
      ["join.tsx", "v2-new"],
    ] as const) {
      const src = read(file)
      expect([file, src.includes("useTrap(")]).toEqual([file, true])
      expect([file, src.includes("scrimDismiss(")]).toEqual([file, true])
      expect([file, /useEscape\([^)]*\{\s*modal:\s*true\s*\}/.test(src)]).toEqual([file, true])
      expect([file, new RegExp(`${mark}[^>]*aria-modal="true"|aria-modal="true"[^>]*${mark}`, "s").test(src)]).toEqual([file, true])
    }
  })
})
