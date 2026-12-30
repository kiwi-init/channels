import { describe, expect, test } from "bun:test"

import { noteField, notesOf, unsavedNotes } from "~/v2/unsaved-sections"

const notes = notesOf([
  { key: "memory.release", value: "tag v2", by: "jow", at: 2 },
  { key: "memory.prefs", value: "short replies", by: "jow", at: 1 },
])

describe("unsavedNotes", () => {
  test("names the notes with words that are not saved, a forgotten one too", () => {
    const kept = new Map([
      [noteField("release"), { text: "tag v3", base: "tag v2" }],
      [noteField("prefs"), { text: "short replies ", base: "short replies" }],
      [noteField("deploy"), { text: "on Friday", base: "on Monday" }],
      ["goal", { text: "ship", base: "" }],
    ])
    expect(unsavedNotes(kept, notes)).toEqual(["release", "deploy"])
  })

  test("a draft somebody else saved in the same words is no draft", () => {
    expect(unsavedNotes(new Map([[noteField("release"), { text: "tag v2", base: "tag v1" }]]), notes)).toEqual([])
  })
})
