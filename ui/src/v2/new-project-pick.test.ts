import { describe, expect, test } from "bun:test"
import { readPick } from "./new-project.tsx"

describe("starting a coordinator again remembers what you picked", () => {
  test("the folder, harness, model and effort come back", () => {
    expect(readPick("~/code/todo", JSON.stringify({ harness: "agy", model: "gemini-4-neon", effort: "high" }))).toEqual({
      folder: "~/code/todo",
      harness: "agy",
      model: "gemini-4-neon",
      effort: "high",
    })
  })

  test("nothing saved, a harness we don't know or a broken save starts on Claude Code", () => {
    expect(readPick(null, null)).toEqual({ folder: "", harness: "claude" })
    expect(readPick("~/x", JSON.stringify({ harness: "gemini", model: " " }))).toEqual({ folder: "~/x", harness: "claude" })
    expect(readPick("~/x", "{not json")).toEqual({ folder: "~/x", harness: "claude" })
  })
})
