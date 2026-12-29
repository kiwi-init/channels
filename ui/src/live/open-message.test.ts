import { describe, expect, test } from "bun:test"

import { specOfWanted } from "~/live/open-message"

const hasSpec = (seq: number): boolean => seq === 150

describe("where a message opens when its thread has a spec (T501)", () => {
  test("the spec's own number opens the spec, also before its message is loaded", () => {
    expect(specOfWanted({ code: "kiwi", seq: 150 }, "kiwi", hasSpec)).toBe(150)
  })

  test("anything said about it opens where it was said, since a spec has no chat", () => {
    expect(specOfWanted({ code: "kiwi", seq: 151 }, "kiwi", hasSpec)).toBeUndefined()
  })

  test("a number wanted in another channel opens nothing here", () => {
    expect(specOfWanted({ code: "ops", seq: 150 }, "kiwi", hasSpec)).toBeUndefined()
  })
})
