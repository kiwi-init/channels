import { describe, expect, test } from "bun:test"

import { flushReads, readingNow, readLater } from "~/v2/read-later"

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe("Mark read waits behind Undo, whatever happens to the sidebar", () => {
  test("it lands once its time is up, with no component around", async () => {
    const read: string[] = []
    readLater([{ code: "a", run: () => read.push("a") }], 10)
    expect([...readingNow()]).toEqual(["a"])
    await wait(30)
    expect(read).toEqual(["a"])
    expect(readingNow().size).toBe(0)
  })

  test("Undo takes back every channel it marked, and none lands", async () => {
    const read: string[] = []
    const undo = readLater(
      [
        { code: "a", run: () => read.push("a") },
        { code: "b", run: () => read.push("b") },
      ],
      10
    )
    undo()
    expect(readingNow().size).toBe(0)
    await wait(30)
    expect(read).toEqual([])
  })

  test("Undo leaves a later Mark read of other channels alone", async () => {
    const read: string[] = []
    const undo = readLater([{ code: "a", run: () => read.push("a") }], 10)
    readLater([{ code: "b", run: () => read.push("b") }], 10)
    undo()
    await wait(30)
    expect(read).toEqual(["b"])
  })

  test("marking a channel again restarts its wait and lands once", async () => {
    const read: string[] = []
    readLater([{ code: "a", run: () => read.push("first") }], 10)
    readLater([{ code: "a", run: () => read.push("second") }], 10)
    await wait(30)
    expect(read).toEqual(["second"])
  })

  test("leaving the page lands what is still waiting at once", () => {
    const read: string[] = []
    readLater([{ code: "a", run: () => read.push("a") }], 60_000)
    flushReads()
    expect(read).toEqual(["a"])
    expect(readingNow().size).toBe(0)
  })
})
