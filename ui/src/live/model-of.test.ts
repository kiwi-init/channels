import { describe, expect, test } from "bun:test"
import { modelOf } from "~/live/map"

describe("an agent's model is the first real one said", () => {
  test("a seat signed with the unpinned placeholder shows the model the session reports", () => {
    expect(modelOf("default", "claude-opus-4-6", undefined)).toBe("claude-opus-4-6")
    expect(modelOf("default", undefined, "gpt-5-codex")).toBe("gpt-5-codex")
  })

  test("a pinned model wins, and nothing real means no model", () => {
    expect(modelOf("claude-sonnet-4-5", "claude-opus-4-6", undefined)).toBe("claude-sonnet-4-5")
    expect(modelOf("default", undefined, "default")).toBeUndefined()
  })
})
