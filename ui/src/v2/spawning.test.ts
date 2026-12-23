import { describe, expect, test } from "bun:test"

import { forgetJoined, forgetStarting, isLate, keepStartingIn, spawnIn, START_WAIT_MS, startingIn, undoStarting } from "~/v2/spawning"

function agent() {
  const stopped: string[] = []
  let settle: (handle: string | null) => void = () => {}
  const started = new Promise<string | null>((ok) => (settle = ok))
  return { stopped, settle, start: () => started, stop: (handle: string) => void stopped.push(handle) }
}
const names = (...all: string[]) => new Set(all)

describe("an agent started from a chip shows as Starting until it joins", () => {
  test("each channel keeps its own rows, whichever one is open", async () => {
    const [a, b] = [agent(), agent()]
    const first = spawnIn("kiwi", "coder", "claude", a, 100)
    void spawnIn("landing", "tester", "codex", b, 200)
    a.settle("quill")
    expect(await first).toBe("quill")
    expect(startingIn("kiwi")).toMatchObject([{ role: "coder", harness: "claude", at: 100, handle: "quill" }])
    expect(startingIn("landing")).toMatchObject([{ role: "tester", harness: "codex", at: 200 }])
    forgetJoined("kiwi", names("atlas"), names("atlas"), 200)
    expect(startingIn("kiwi")).toHaveLength(1)
    forgetJoined("kiwi", names("atlas", "quill"), names("atlas", "quill"), 200)
    expect(startingIn("kiwi")).toEqual([])
    expect(startingIn("landing")).toHaveLength(1)
  })

  test("of two starts with the same role, only the one that joined goes", async () => {
    const [a, b] = [agent(), agent()]
    const both = [spawnIn("twins", "coder", "claude", a, 100), spawnIn("twins", "coder", "claude", b, 100)]
    a.settle("quill")
    b.settle("otto")
    await Promise.all(both)
    forgetJoined("twins", names("otto"), names("otto"), 200)
    expect(startingIn("twins").map((s) => s.handle)).toEqual(["quill"])
  })

  test("a start that fails takes its row away", async () => {
    const a = agent()
    const done = spawnIn("fails", "coder", "claude", a)
    expect(startingIn("fails")).toHaveLength(1)
    a.settle(null)
    expect(await done).toBeNull()
    expect(startingIn("fails")).toEqual([])
    expect(a.stopped).toEqual([])
  })

  test("a row is late after three minutes, and an agent that joined but is offline takes its late row away", async () => {
    const a = agent()
    const done = spawnIn("late", "coder", "claude", a, 1_000)
    a.settle("quill")
    await done
    const [row] = startingIn("late")
    expect(isLate(row!, 1_000 + START_WAIT_MS - 1)).toBe(false)
    expect(isLate(row!, 1_000 + START_WAIT_MS)).toBe(true)
    forgetJoined("late", names(), names("quill"), 1_000 + START_WAIT_MS - 1)
    expect(startingIn("late")).toHaveLength(1)
    forgetJoined("late", names(), names("quill"), 1_000 + START_WAIT_MS)
    expect(startingIn("late")).toEqual([])
  })
})

describe("only Undo stops an agent", () => {
  test("Undo while it has no name yet stops it as soon as it gets one", async () => {
    const a = agent()
    const done = spawnIn("undone", "coder", "claude", a)
    undoStarting("undone", startingIn("undone")[0]!.id, a.stop)
    expect(startingIn("undone")).toEqual([])
    a.settle("quill")
    expect(await done).toBeNull()
    expect(a.stopped).toEqual(["quill"])
  })

  test("Undo once it has a name stops it at once, and only once", async () => {
    const a = agent()
    const done = spawnIn("named", "coder", "claude", a)
    a.settle("quill")
    await done
    const { id } = startingIn("named")[0]!
    undoStarting("named", id, a.stop)
    undoStarting("named", id, a.stop)
    expect(a.stopped).toEqual(["quill"])
  })

  test("Dismiss leaves an agent alone whose start is still under way, and so does leaving the channel", async () => {
    const [a, b] = [agent(), agent()]
    const both = [spawnIn("dismissed", "coder", "claude", a), spawnIn("left", "coder", "claude", b)]
    forgetStarting("dismissed", startingIn("dismissed")[0]!.id)
    keepStartingIn(names("elsewhere"))
    expect(startingIn("left")).toEqual([])
    a.settle("quill")
    b.settle("otto")
    await Promise.all(both)
    expect([...a.stopped, ...b.stopped]).toEqual([])
    expect(startingIn("dismissed")).toEqual([])
    expect(startingIn("left")).toEqual([])
  })
})

test("nothing changed means the same list, so nothing renders again", () => {
  void spawnIn("same", "coder", "claude", agent())
  const before = startingIn("same")
  forgetJoined("same", names("atlas"), names("atlas"), Date.now())
  keepStartingIn(names("same"))
  expect(startingIn("same")).toBe(before)
  expect(startingIn("nobody")).toBe(startingIn("nothing"))
})
