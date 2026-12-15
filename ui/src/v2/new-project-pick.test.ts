import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { usableFolder, wholeFolder } from "./folder-pick.tsx"
import { holdFirstAsk, joinedNow } from "./first-ask.ts"
import { nameFromFolder, readPick } from "./new-project.tsx"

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

describe("choosing a folder names the channel", () => {
  test("the name is the folder's own name, on any separator", () => {
    expect(nameFromFolder("~/code/landing-site")).toBe("landing-site")
    expect(nameFromFolder("/Users/maya/work/billing-api/")).toBe("billing-api")
    expect(nameFromFolder("C:\\Users\\maya\\src\\shop")).toBe("shop")
  })

  test("a whole home folder or an empty one names nothing", () => {
    expect(nameFromFolder("~")).toBe("")
    expect(nameFromFolder("/Users/maya")).toBe("")
    expect(nameFromFolder("  ")).toBe("")
  })

  test("a long folder name fits the 40 characters a name takes", () => {
    expect(nameFromFolder(`~/code/${"a".repeat(60)}`)).toHaveLength(40)
  })
})

describe("the first ask waits for the orchestrator", () => {
  test("it goes once, the moment the orchestrator joins", () => {
    holdFirstAsk("landing", "Set up the hero")
    expect(joinedNow("landing")).toEqual({ ours: true, ask: "Set up the hero" })
    expect(joinedNow("landing")).toEqual({ ours: false })
  })

  test("writing it again replaces what was held, and Undo drops it", () => {
    holdFirstAsk("shop", "first")
    holdFirstAsk("shop", "second")
    expect(joinedNow("shop").ask).toBe("second")
    holdFirstAsk("shop", "third")
    holdFirstAsk("shop", null)
    expect(joinedNow("shop")).toEqual({ ours: false })
  })

  test("a channel whose orchestrator was already there sends nothing", () => {
    expect(joinedNow("kiwi")).toEqual({ ours: false })
  })
})

describe("the folder button keeps focus while the system picker is open", () => {
  test("it is marked busy with aria-disabled, never disabled, so focus doesn't drop to the page", () => {
    const src = readFileSync(join(import.meta.dir, "folder-pick.tsx"), "utf8")
    expect(src).toContain("aria-disabled={open || undefined}")
    expect(src).not.toContain("disabled={open}")
  })
})
