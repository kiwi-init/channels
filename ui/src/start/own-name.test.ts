import { describe, expect, test } from "bun:test"

import { nameFrom } from "~/start/own-name"

describe("a first run is named after the computer's account", () => {
  test("the account name is the handle a signed-in person would get", () => {
    expect(nameFrom("jow")).toBe("jow")
    expect(nameFrom("jonatas.walker")).toBe("jonatas.walker")
    expect(nameFrom("Jonatas Walker")).toBe("jonatas-walker")
  })

  test("accents drop to their letters, and it fits the limit", () => {
    expect(nameFrom("João")).toBe("joao")
    expect(nameFrom("x".repeat(40))).toHaveLength(32)
  })

  test("a reserved name, or none, gives a handle instead", () => {
    for (const missing of [undefined, "", "  ", "@@@", "admin", "Admin", "person", "kiwi", "system"]) expect(nameFrom(missing)).toMatch(/^[a-z]+-[a-z]+$/)
  })
})
