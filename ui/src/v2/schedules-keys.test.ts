import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"

test("Escape in a scheduled task's form closes the form, not Channel settings", () => {
  const src = readFileSync(join(import.meta.dir, "schedules.tsx"), "utf8")
  const form = src.slice(src.indexOf("<form"), src.indexOf("<label", src.indexOf("<form")))
  expect(form).toMatch(/onKeyDown=\{\(e\) => \{\s*if \(e\.key !== "Escape" \|\| composing\(e\)\) return\s*e\.preventDefault\(\)\s*e\.stopPropagation\(\)\s*onClose\(\)/)
})
