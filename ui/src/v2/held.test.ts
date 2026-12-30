import { describe, expect, test } from "bun:test"

import { flushHeld, heldKey, heldNow, hold, holdAgain, holdInPalette, holdValue, settleHeld, undoHeld } from "~/v2/held"

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe("an answer waits behind Undo before it goes", () => {
  test("it goes once its time is up, and leaves the held list", async () => {
    const sent: string[] = []
    hold("a", "Yes", () => sent.push("a"), 10)
    expect(heldNow().map((h) => h.id)).toEqual(["a"])
    expect(sent).toEqual([])
    await wait(30)
    expect(sent).toEqual(["a"])
    expect(heldNow()).toEqual([])
  })

  test("Undo takes back the answer it names, and that one never goes", async () => {
    const sent: string[] = []
    hold("a", "Yes", () => sent.push("a"), 10)
    hold("b", "Allow", () => sent.push("b"), 10)
    expect(undoHeld("b")?.label).toBe("Allow")
    expect(heldNow().map((h) => h.id)).toEqual(["a"])
    await wait(30)
    expect(sent).toEqual(["a"])
  })

  test("answering the same ask again replaces the held answer", async () => {
    const sent: string[] = []
    hold("a", "Yes", () => sent.push("yes"), 10)
    hold("a", "No", () => sent.push("no"), 10)
    expect(heldNow().map((h) => h.label)).toEqual(["No"])
    await wait(30)
    expect(sent).toEqual(["no"])
  })

  test("leaving the page sends what is still held at once", () => {
    const sent: string[] = []
    hold("a", "Yes", () => sent.push("a"), 60_000)
    flushHeld()
    expect(sent).toEqual(["a"])
    expect(heldNow()).toEqual([])
  })

  test("settling one held change sends it now and leaves the others waiting", async () => {
    const sent: string[] = []
    hold("a", "Removed repo", () => sent.push("a"), 10)
    hold("b", "#launch", () => sent.push("b"), 10)
    settleHeld("b")
    expect(sent).toEqual(["b"])
    expect(heldNow().map((h) => h.id)).toEqual(["a"])
    settleHeld("b")
    await wait(30)
    expect(sent).toEqual(["b", "a"])
  })

  test("Undo tells the change it was taken back, and a send or a replace does not", () => {
    const undone: string[] = []
    hold(
      "a",
      "Yes",
      () => {},
      60_000,
      () => undone.push("a")
    )
    hold(
      "a",
      "No",
      () => {},
      60_000,
      () => undone.push("a2")
    )
    hold(
      "b",
      "Allow",
      () => {},
      60_000,
      () => undone.push("b")
    )
    settleHeld("b")
    expect(undone).toEqual([])
    undoHeld("a")
    expect(undone).toEqual(["a2"])
  })

  test("holding again starts the time over and keeps the change, its value and its Undo", async () => {
    const said: string[] = []
    hold(
      "a",
      "Yes",
      () => said.push("sent"),
      40,
      () => said.push("undone")
    )
    await wait(25)
    expect(holdAgain("a")?.label).toBe("Yes")
    await wait(25)
    expect(said).toEqual([])
    undoHeld("a")
    expect(said).toEqual(["undone"])
    holdValue("b", "Removed", "kiwi/repo", () => said.push("removed"))
    holdAgain("b")
    expect(heldNow().map((h) => [h.id, h.value])).toEqual([["b", "kiwi/repo"]])
    flushHeld()
    expect(said).toEqual(["undone", "removed"])
    expect(holdAgain("b")).toBeNull()
  })

  test("Undo with nothing held does nothing", () => {
    expect(undoHeld("gone")).toBeNull()
  })

  test("only an answer picked in the palette is marked as the palette's own", () => {
    hold("a", "maya", () => {}, 60_000)
    holdInPalette("b", "Yes", () => {})
    expect(heldNow().map((h) => [h.id, h.inPalette])).toEqual([
      ["a", undefined],
      ["b", true],
    ])
    flushHeld()
  })

  test("one key per channel and ask, so the palette and the composer hold the same answer", () => {
    expect(heldKey("abc", "12")).toBe("abc:12")
  })
})
