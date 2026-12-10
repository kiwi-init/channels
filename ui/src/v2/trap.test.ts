import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"

const read = (name: string) => readFileSync(join(import.meta.dir, name), "utf8")

describe("v2's sheets keep the keyboard inside", () => {
  test("the palette, Settings and a new project each trap focus and say they're modal", () => {
    for (const [file, mark] of [
      ["palette.tsx", "v2-palette"],
      ["settings.tsx", "v2-sheet"],
      ["new-project.tsx", "v2-new"],
    ] as const) {
      const src = read(file)
      expect([file, src.includes("useTrap(")]).toEqual([file, true])
      expect([file, new RegExp(`className="${mark}"[^>]*aria-modal="true"|aria-modal="true"[^>]*className="${mark}"`, "s").test(src)]).toEqual([file, true])
    }
  })
})
