import { describe, expect, test } from "bun:test"

import { notesShown, withKept } from "~/v2/memory"

const note = (topic: string, text = "") => ({ topic, key: `memory.${topic}`, text, by: "jow", ts: 1 })

describe("notesShown", () => {
  const four = [note("release", "tag on v2"), note("prefs", "short replies"), note("deploy"), note("hooks")]

  test("filters by topic and text once the search box is on screen", () => {
    expect(notesShown(four, "  TAG ").map((n) => n.topic)).toEqual(["release"])
    expect(notesShown(four, "hoo").map((n) => n.topic)).toEqual(["hooks"])
    expect(notesShown(four, " ")).toBe(four)
  })

  test("accents are optional both ways", () => {
    const notes = [note("decisões", "versão nova"), note("café"), note("deploy"), note("hooks")]
    expect(notesShown(notes, "decisoes").map((n) => n.topic)).toEqual(["decisões"])
    expect(notesShown(notes, "VERSAO").map((n) => n.topic)).toEqual(["decisões"])
    expect(notesShown(four, "réléase").map((n) => n.topic)).toEqual(["release"])
  })

  test("a query left over after the box hides filters nothing", () => {
    const three = four.slice(0, 3)
    expect(notesShown(three, "hooks")).toBe(three)
  })
})

describe("withKept", () => {
  const saved = [note("release", "tag on v2")]

  test("a note somebody forgot while its edit waits here stays in the list, empty", () => {
    expect(withKept(saved, ["release", "deploy"])).toEqual([...saved, { topic: "deploy", key: "memory.deploy", text: "", by: "", ts: 0 }])
  })

  test("edits of saved notes add nothing", () => {
    expect(withKept(saved, ["release"])).toBe(saved)
  })
})
