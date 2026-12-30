import { afterEach, describe, expect, test } from "bun:test"

import { forgetKeptWords } from "~/v2/kept-words"
import { NEW_ROLE, type NewRole, newRoles, saveRole } from "~/v2/role-draft"

const typed: NewRole = { text: "someone who counts the beans", named: null }
const kept = () => newRoles.get("garden", NEW_ROLE)

describe("words for a new role go only when the whole role is saved", () => {
  afterEach(() => forgetKeptWords())

  const writes = (...answers: boolean[]) => {
    const sent: number[] = []
    return { sent, all: answers.map((ok, i) => async () => (sent.push(i), ok)) }
  }

  test("all saved: they go", async () => {
    const { sent, all } = writes(true, true, true)
    expect(await saveRole("garden", typed, "counts", all)).toBe(true)
    expect(sent).toEqual([0, 1, 2])
    expect(kept()).toBeUndefined()
  })

  test("the first refused: they stay, nothing more is sent, and the name is free again", async () => {
    const { sent, all } = writes(false, true, true)
    expect(await saveRole("garden", typed, "counts", all)).toBe(false)
    expect(sent).toEqual([0])
    expect(kept()).toEqual(typed)
  })

  test("a later one refused: they stay with the role that was begun, also after another refusal", async () => {
    expect(await saveRole("garden", typed, "counts", writes(true, false).all)).toBe(false)
    expect(kept()).toEqual({ ...typed, as: "counts" })
    expect(await saveRole("garden", { ...typed, as: "counts" }, "counts", writes(false).all)).toBe(false)
    expect(kept()).toEqual({ ...typed, as: "counts" })
  })

  test("cancelled or signed out between two writes: the next one is not sent", async () => {
    const sent: string[] = []
    const all = [
      async () => {
        sent.push("role")
        forgetKeptWords()
        return true
      },
      async () => sent.push("brief") > 0,
    ]
    expect(await saveRole("garden", typed, "counts", all)).toBe(false)
    expect(sent).toEqual(["role"])
    expect(kept()).toBeUndefined()
  })
})
