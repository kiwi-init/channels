import { describe, expect, test } from "bun:test"

import { notesShown } from "~/v2/memory"

const note = (topic: string, text = "") => ({ topic, key: `memory.${topic}`, text, by: "jow", ts: 1 })

describe("notesShown", () => {
  const four = [note("release", "tag on v2"), note("prefs", "short replies"), note("deploy"), note("hooks")]

  test("filters by topic and text once the search box is on screen", () => {
    expect(notesShown(four, "  TAG ").map((n) => n.topic)).toEqual(["release"])
    expect(notesShown(four, "hoo").map((n) => n.topic)).toEqual(["hooks"])
    expect(notesShown(four, " ")).toBe(four)
  })

  test("a query left over after the box hides filters nothing", () => {
    const three = four.slice(0, 3)
    expect(notesShown(three, "hooks")).toBe(three)
  })
})
