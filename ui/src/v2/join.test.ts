import "~/i18n/en/shell-later"
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { inviteCode } from "~/start/join"
import { plainWhy } from "~/v2/why"

describe("v2 joins a project with its own sheet", () => {
  test("v2 mounts its join sheet, and v1's dialog stays out of v2", () => {
    expect(readFileSync(join(import.meta.dir, "shell.tsx"), "utf8")).toMatch(/<SheetGuard key=\{nav\.invited\}[^>]*>\s*<JoinSheet \/>/)
    expect(readFileSync(join(import.meta.dir, "..", "shell", "root.tsx"), "utf8")).toContain('nav.dialog === "join" && !v2')
  })

  test("it reads the same invites as v1", () => {
    expect(inviteCode("kiwi://join/mc2-abc")).toBe("mc2-abc")
    expect(inviteCode("https://kiwi.example/j#mc2-abc")).toBe("mc2-abc")
    expect(inviteCode("not an invite")).toBeNull()
  })

  test("errors from the computer are said in plain words", () => {
    expect(plainWhy(new Error("ENOENT: no such file or directory, open '/x'"))).not.toContain("ENOENT")
    expect(plainWhy(new Error("the relay returned 503"))).toBe("the relay returned 503")
  })
})
