import { describe, expect, test } from "bun:test"
import { freeNick } from "~/live/fork"

describe("a fork's agent gets a name no one here has", () => {
  test("the first fork is Fork, the next Fork 2", () => {
    expect(freeNick("Fork", ["Coordinator", "Coder"])).toBe("Fork")
    expect(freeNick("Fork", ["Coordinator", "fork"])).toBe("Fork 2")
    expect(freeNick("Fork", ["Fork", "Fork 2"])).toBe("Fork 3")
  })
})
