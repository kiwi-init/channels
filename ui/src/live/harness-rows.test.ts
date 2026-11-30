import { describe, expect, test } from "bun:test"
import { type HarnessRow } from "@kiwi/core/harnesses.ts"
import { harnessChoices, harnessLoader, LISTED } from "~/live/harness-rows"
import { harnessOf } from "~/live/map"

const row = (harness: HarnessRow["harness"], over: Partial<HarnessRow> = {}): HarnessRow => ({
  harness,
  path: `/bin/${harness}`,
  version: "1.0.0",
  wake: null,
  why: null,
  ...over,
})

describe("the harnesses Settings lists for this computer", () => {
  test("a harness that's there is listed as installed, with its version and path", () => {
    expect(harnessChoices([row("codex")])).toEqual([{ id: "codex", label: "Codex", installed: true, version: "1.0.0", path: "/bin/codex" }])
  })

  test("one that's missing is listed as not installed", () => {
    expect(harnessChoices([row("codex", { path: null, version: null })])).toEqual([{ id: "codex", label: "Codex", installed: false }])
  })

  test("each harness shows once", () => {
    expect(harnessChoices([row("codex"), row("codex", { path: "/other/codex" })]).map((h) => h.path)).toEqual(["/bin/codex"])
  })
})

test("Antigravity CLI is listed by its own name, and its seats show as agy (T2464)", () => {
  expect(harnessChoices([row("agy", { version: "1.4.12" })])).toEqual([{ id: "agy", label: "Antigravity CLI", installed: true, version: "1.4.12", path: "/bin/agy" }])
  expect(harnessOf("antigravity")).toBe("agy")
  expect(LISTED.agy).toBe("agy")
})

describe("New agent's harness list while the daemon starts (T466)", () => {
  const settle = () => new Promise((done) => setTimeout(done, 20))
  const answers = (...said: (HarnessRow[] | Error)[]) => {
    let asked = 0
    const ask = () => {
      const next = said[Math.min(asked++, said.length - 1)]!
      return next instanceof Error ? Promise.reject(next) : Promise.resolve(next)
    }
    return { ask, asked: () => asked }
  }

  test("a daemon that answers after the app opens still fills the list", async () => {
    const daemon = answers(new Error("no daemon.sock yet"), [], [row("claude")])
    const taken: HarnessRow[][] = []
    const loader = harnessLoader(daemon.ask, (rows) => taken.push(rows), 1)
    loader.load()
    await settle()
    loader.stop()
    expect(taken).toEqual([[row("claude")]])
    expect(daemon.asked()).toBe(3)
  })

  test("a failed reload keeps the list already shown", async () => {
    const daemon = answers([row("claude")], new Error("daemon restarting"))
    const taken: HarnessRow[][] = []
    const loader = harnessLoader(daemon.ask, (rows) => taken.push(rows), 1, 0)
    loader.load()
    await settle()
    loader.load()
    await settle()
    expect(taken).toEqual([[row("claude")]])
  })

  test("it stops asking after its tries, and the next load starts again", async () => {
    const daemon = answers([])
    const loader = harnessLoader(daemon.ask, () => {}, 1, 2)
    loader.load()
    await settle()
    expect(daemon.asked()).toBe(3)
    loader.load()
    await settle()
    loader.stop()
    expect(daemon.asked()).toBe(6)
  })

  test("stop ends the retries", async () => {
    const daemon = answers([])
    const loader = harnessLoader(daemon.ask, () => {}, 5)
    loader.load()
    loader.stop()
    await settle()
    expect(daemon.asked()).toBe(1)
  })
})
