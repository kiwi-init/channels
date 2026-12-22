import { describe, expect, test } from "bun:test"
import { type HarnessRow } from "@kiwi/core/harnesses.ts"
import { SPAWN_HARNESSES } from "@kiwi/core/spawn-harnesses.ts"
import { askAgainIn, harnessAsk, harnessChoices, KIT_AGAIN_MS, LISTED, waitsForKit } from "~/live/harness-rows"
import { harnessOf } from "~/live/map"
import { SOON_MS } from "~/live/paced"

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

  test("every harness a role can name is listed, with why its models aren't there", () => {
    const rows = SPAWN_HARNESSES.map((h) => row(h, { kitState: "unreadable" }))
    expect(harnessChoices(rows).map((h) => [h.id as string, h.kitState])).toEqual(SPAWN_HARNESSES.map((h) => [h, "unreadable"]))
  })

  test("each harness shows once", () => {
    expect(harnessChoices([row("codex"), row("codex", { path: "/other/codex" })]).map((h) => h.path)).toEqual(["/bin/codex"])
  })
})

test("Antigravity CLI is listed by its own name, and its seats show as agy (T2464)", () => {
  expect(harnessChoices([row("agy", { version: "1.4.12" })])).toEqual([{ id: "agy", label: "Antigravity CLI", installed: true, version: "1.4.12", path: "/bin/agy" }])
  expect(harnessChoices([row("mcode", { version: "0.8.2" })])).toEqual([{ id: "mcode", label: "MiniMax Code", installed: true, version: "0.8.2", path: "/bin/mcode" }])
  expect(harnessOf("antigravity")).toBe("agy")
  expect(LISTED.agy).toBe("agy")
})

describe("harnesses that couldn't be asked for", () => {
  test("a failure leaves the last list alone and is asked again soon; an empty answer is taken as the list", async () => {
    let shown: HarnessRow[] = [row("claude")]
    const took = (rows: HarnessRow[]) => void (shown = rows)
    expect(await harnessAsk(() => Promise.reject(new Error("the daemon didn't answer")), took)()).toBe(SOON_MS)
    expect(shown).toEqual([row("claude")])
    expect(await harnessAsk(async () => [row("codex")], took)()).toBeNull()
    expect(shown).toEqual([row("codex")])
    expect(await harnessAsk(async () => [], took)()).toBe(SOON_MS)
    expect(shown).toEqual([])
  })
})

describe("the app asks for the harnesses once more while a catalog is still being read", () => {
  test("an installed ACP harness without a catalog is worth asking again; one with a catalog, or a missing or non-ACP one, isn't", () => {
    const kit = { models: [{ id: "m", label: "M" }], efforts: [], model: "m", effort: null, complete: true as const }
    expect(waitsForKit([row("agy")])).toBe(true)
    expect(waitsForKit([row("opencode", { kit }), row("agy", { kit })])).toBe(false)
    expect(askAgainIn([])).toBe(SOON_MS)
    expect(askAgainIn([row("agy")])).toBe(KIT_AGAIN_MS)
    expect(askAgainIn([row("agy", { kit })])).toBeNull()
    expect(waitsForKit([row("codex", { kitState: "asking" })])).toBe(true)
    expect(waitsForKit([row("codex", { kitState: "unreadable" }), row("agy", { kitState: "unreadable" })])).toBe(false)
    expect(waitsForKit([row("agy", { path: null, version: null }), row("codex"), row("claude")])).toBe(false)
  })
})
