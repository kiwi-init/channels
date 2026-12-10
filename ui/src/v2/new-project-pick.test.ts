import { describe, expect, test } from "bun:test"
import { usableFolder, wholeFolder } from "./folder-pick.tsx"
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

describe("a channel can't start its orchestrator in a whole home folder or disk", () => {
  test("home folders and roots are refused, on macOS, Linux and Windows, with or without a trailing slash", () => {
    for (const folder of ["~", "~/", "/", "/Users/jow", "/Users/jow/", "/home/maya", "/root", "/var/home/maya", "C:", "C:\\", "C:\\Users\\Maya"]) {
      expect(wholeFolder(folder)).toBe(true)
      expect(usableFolder(folder)).toBe(false)
    }
  })

  test("a project inside them is fine, and an empty field is simply not ready", () => {
    for (const folder of ["~/code/todo", "/Users/jow/Channels-v2", "/home/maya/app", "D:\\work\\app"]) expect(usableFolder(folder)).toBe(true)
    expect(wholeFolder("")).toBe(false)
    expect(usableFolder(" ")).toBe(false)
  })
})
