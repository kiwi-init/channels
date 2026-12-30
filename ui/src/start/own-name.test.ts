import { describe, expect, test } from "bun:test"

import { nameFrom, startNaming } from "~/start/own-name"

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

const settle = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

describe("naming the computer on first run", () => {
  test("an effect that runs twice names it once, and a failure shows the form", async () => {
    const asked = { current: null as Promise<boolean> | null }
    let calls = 0
    let failures = 0
    const stop = startNaming(
      asked,
      async () => {
        calls++
        return false
      },
      () => failures++
    )
    stop()
    startNaming(
      asked,
      async () => {
        calls++
        return false
      },
      () => failures++
    )
    await settle()
    expect(calls).toBe(1)
    expect(failures).toBe(1)
  })

  test("a screen that went away is not told its naming failed", async () => {
    let finish: (made: boolean) => void = () => {}
    let failures = 0
    const stop = startNaming(
      { current: null },
      () =>
        new Promise<boolean>((ok) => {
          finish = ok
        }),
      () => failures++
    )
    stop()
    finish(false)
    await settle()
    expect(failures).toBe(0)
  })

  test("a name that can't be saved still shows the form", async () => {
    let failures = 0
    startNaming(
      { current: null },
      () => Promise.reject(new Error("the app didn't answer")),
      () => failures++
    )
    await settle()
    expect(failures).toBe(1)
  })
})
