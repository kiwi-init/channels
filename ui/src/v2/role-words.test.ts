import { describe, expect, test } from "bun:test"
import { areasFrom, freeName, nameFrom, roleSlug, suggestedRoles } from "./role-words.ts"

describe("a role from a sentence", () => {
  test("a word or two is the name; a sentence is named for what it's about", () => {
    expect(nameFrom("Security")).toBe("security")
    expect(nameFrom("QA & perf")).toBe("qa-perf")
    expect(nameFrom("someone who checks auth and payments for security holes")).toBe("security")
    expect(nameFrom("writes and reviews database migrations, careful with data")).toBe("migrations")
    expect(nameFrom("keeps the README in step with every change")).toBe("docs")
    expect(nameFrom("polishes onboarding copy and tone")).toBe("polishes")
    expect(nameFrom("security, docs, migrations")).toBe("security")
    expect(nameFrom("   ")).toBe("")
  })

  test("names are slugs, and a taken one gets a number", () => {
    expect(roleSlug("  Ünïcode Role!! ")).toBe("unicode-role")
    expect(roleSlug("3d printing")).toBe("d-printing")
    expect(freeName("security", ["security", "security-2"])).toBe("security-3")
    expect(freeName("", [])).toBe("")
  })

  test("folders come from paths in the words and from folders work already touched", () => {
    const known = ["src/auth", "src/payments", "ui/src/i18n", "db/migrations", "docs"]
    expect(areasFrom("someone who checks auth and payments for security holes", known)).toEqual(["src/auth", "src/payments"])
    expect(areasFrom("owns ./android/app/ and the release scripts", known)).toEqual(["android/app"])
    expect(areasFrom("writes migrations", known)).toEqual(["db/migrations"])
    expect(areasFrom("../etc/ is off limits", known)).toEqual([])
  })
})

describe("suggested roles", () => {
  const now = 1_000_000
  const task = (areas: string[], updatedAt = now) => ({ areas, updatedAt })
  test("a folder recent tasks keep touching, that no role takes, is offered once", () => {
    const tasks = [
      task(["db/migrations"]),
      task(["db/migrations"]),
      task(["db/migrations", "src/auth"]),
      task(["src/auth"]),
      task(["src/auth"]),
      task(["ui/x"], 0),
      task(["ui/x"], 0),
      task(["ui/x"], 0),
    ]
    expect(suggestedRoles(tasks, [], ["default"], now - 10)).toEqual([
      { name: "migrations", area: "db/migrations", tasks: 3 },
      { name: "auth", area: "src/auth", tasks: 3 },
    ])
    expect(suggestedRoles(tasks, ["src"], ["migrations"], now - 10)).toEqual([{ name: "migrations-2", area: "db/migrations", tasks: 3 }])
  })
})
