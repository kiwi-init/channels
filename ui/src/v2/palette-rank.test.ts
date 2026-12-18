import { describe, expect, test } from "bun:test"

import { fuzzy, ranked } from "~/v2/palette-rank"

describe("the palette matches what you meant", () => {
  test("a word that starts with the query beats one that only contains it", () => {
    expect(fuzzy("release notes", "rel")!).toBeGreaterThan(fuzzy("unreleased", "rel")!)
    expect(fuzzy("launch-plan", "plan")!).toBeGreaterThan(fuzzy("airplane", "plan")!)
  })

  test("a few letters in a short stretch still match, closest first", () => {
    expect(fuzzy("design", "dsgn")).not.toBeNull()
    expect(fuzzy("design", "dsgn")!).toBeLessThan(fuzzy("design", "des")!)
  })

  test("letters scattered across a long text don't match", () => {
    expect(fuzzy("Should the redesign go to everyone at once, or behind a setting", "cobalt")).toBeNull()
    expect(fuzzy("Find why the relay drops sockets at 10k", "ship")).toBeNull()
  })

  test("case doesn't matter", () => {
    expect(fuzzy("Cobalt", "coB")).not.toBeNull()
  })

  test("accents don't matter, so a Portuguese title is found without typing them", () => {
    expect(fuzzy("Configurações", "configuracoes")).toBe(fuzzy("configuracoes", "configuracoes"))
    expect(fuzzy("Notas da versão", "versao")).not.toBeNull()
    expect(fuzzy("release", "réle")).not.toBeNull()
  })
})

describe("the palette puts the group with the best match first", () => {
  const items = [
    { group: "needs", text: "atlas asks Should the redesign go to everyone at once" },
    { group: "threads", text: "Write the 1.0 release notes" },
    { group: "rooms", text: "releases" },
    { group: "rooms", text: "design" },
    { group: "people", text: "cobalt", note: "running Edit" },
  ]
  const texts = (q: string) => ranked(items, q).map((i) => i.text)

  test("an exact room name comes before an ask that merely holds the letters", () => {
    expect(texts("releas")).toEqual(["releases", "Write the 1.0 release notes"])
    expect(texts("cobalt")).toEqual(["cobalt"])
  })

  test("groups stay together, and equal groups keep their usual order", () => {
    expect(texts("de")).toEqual(["design", "atlas asks Should the redesign go to everyone at once"])
  })

  test("nothing matched, nothing shown", () => {
    expect(ranked(items, "zzz")).toEqual([])
  })
})
