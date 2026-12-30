import { describe, expect, test } from "bun:test"

import { moveWords } from "~/panels/task-moves"
import { DEMO_CHANNEL as channel } from "~/demo/data"

describe("task activity words", () => {
  test("naming yourself the reviewer reads as taking the review", () => {
    expect(moveWords(channel, { seq: 1, by: "jow", at: 0, what: "reviewer", to: "jow" })).toBe("took the review")
  })

  test("naming someone else still asks them", () => {
    expect(moveWords(channel, { seq: 2, by: "jow", at: 0, what: "reviewer", to: "atlas" })).toBe("asked atlas to review it")
  })
  test("a mention names the room it was in, but the v2 look has no general room", () => {
    const mention = (room: string) => moveWords(channel, { seq: 3, by: "win", at: 0, what: "mention", where: { kind: "room", room } })
    expect(mention("general")).toBe("mentioned it in #general")
    Object.defineProperty(globalThis, "location", { value: { search: "?v2=1" }, configurable: true })
    try {
      expect(mention("general")).toBe("mentioned it in a message")
      expect(mention("ideas")).toBe("mentioned it in #ideas")
    } finally {
      Reflect.deleteProperty(globalThis, "location")
    }
  })
})
