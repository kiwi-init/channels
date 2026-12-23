import { describe, expect, test } from "bun:test"

import { forgetJoined, forgetStarting, isLate, spawnIn, START_WAIT_MS, startingIn } from "~/v2/spawning"

function agent() {
  const stopped: string[] = []
  let settle: (handle: string | null) => void = () => {}
  const started = new Promise<string | null>((ok) => (settle = ok))
  return { stopped, settle, start: () => started, stop: (handle: string) => void stopped.push(handle) }
}

describe("an agent started from a chip shows as Starting until it joins", () => {
  test("each channel keeps its own rows, whichever one is open", async () => {
    const [a, b] = [agent(), agent()]
    const first = spawnIn("kiwi", "coder", "claude", a, 100)
    void spawnIn("landing", "tester", "codex", b, 200)
    a.settle("quill")
    expect(await first).toBe("quill")
    expect(startingIn("kiwi")).toMatchObject([{ role: "coder", harness: "claude", at: 100, handle: "quill" }])
    expect(startingIn("landing")).toMatchObject([{ role: "tester", harness: "codex", at: 200 }])
    forgetJoined("kiwi", new Set(["atlas"]))
    expect(startingIn("kiwi")).toHaveLength(1)
    forgetJoined("kiwi", new Set(["atlas", "quill"]))
    expect(startingIn("kiwi")).toEqual([])
    expect(startingIn("landing")).toHaveLength(1)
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

  test("Undo before the agent has a name stops it as soon as it gets one", async () => {
    const a = agent()
    const done = spawnIn("undone", "coder", "claude", a)
    forgetStarting("undone", startingIn("undone")[0]!.id)
    a.settle("quill")
    expect(await done).toBeNull()
    expect(a.stopped).toEqual(["quill"])
    expect(startingIn("undone")).toEqual([])
  })

  test("a row is late after three minutes, not before", () => {
    const row = { id: 1, role: "coder", harness: "claude" as const, at: 1_000 }
    expect(isLate(row, 1_000 + START_WAIT_MS - 1)).toBe(false)
    expect(isLate(row, 1_000 + START_WAIT_MS)).toBe(true)
  })

  test("nothing changed means the same list, so nothing renders again", () => {
    void spawnIn("same", "coder", "claude", agent())
    const before = startingIn("same")
    forgetJoined("same", new Set(["atlas"]))
    expect(startingIn("same")).toBe(before)
    expect(startingIn("nobody")).toBe(startingIn("nothing"))
  })
})
