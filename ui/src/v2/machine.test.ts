import "~/i18n/en/v2"
import { describe, expect, test } from "bun:test"
import { endedWhy } from "~/agent-state"
import { gateOf, limitOf, machineLine, scoreLine, spawnChips } from "./agents.tsx"

describe("each agent shows its machine, and a role's needs gate who can take it", () => {
  test("the machine line names the platform and the tools worth noticing", () => {
    expect(machineLine({ platform: "macOS arm64", tools: ["git", "bun", "xcode", "gh"] })).toBe("macOS arm64 · xcode")
    expect(machineLine({ platform: "Linux x64" })).toBe("Linux x64")
    expect(machineLine({})).toBe("")
  })

  test("the gate counts the agents that have every need, and names what's missing when none do", () => {
    const agents = [
      { name: "atlas", has: ["git", "xcode", "darwin", "arm64"] },
      { name: "win", has: ["git", "docker", "linux", "x64"] },
    ]
    expect(gateOf(["xcode"], agents)).toEqual({ fit: ["atlas"], missing: [] })
    expect(gateOf(["cuda", "linux"], agents)).toEqual({ fit: [], missing: ["cuda"] })
  })

  test("a role's score line shows its harness's busiest folders, once a few tasks were reviewed", () => {
    const s = (area: string, firstPass: number | null, reviewed: number) => ({ harness: "codex", area, tasks: reviewed, reviewed, firstPass, rounds: 1, ms: 1, cost: null, tokens: null })
    expect(scoreLine([s("ui", 0.5, 4), s("src/relay", 0.82, 11), s("docs", null, 0), s("other", 1, 6)], "codex")).toBe("src/relay 82% · other folders 100% · ui 50%")
    expect(scoreLine([s("ui", 1, 2)], "codex")).toBe("")
    expect(scoreLine([s("ui", 0.5, 4)], "claude")).toBe("")
  })
})

describe("T705: an agent the coordinator ended shows as ended", () => {
  const turn = (seat: string, at: number, session = "s") => ({ seq: at, at, seat, session, commit: null })
  const fact = { key: "ended.fox", value: "T3 is done", by: "lead", at: 100 }

  test("the coordinator's why shows until the agent takes a turn after the end", () => {
    expect(endedWhy({ facts: [fact], turns: [turn("fox", 90)] }, "fox")).toBe("T3 is done")
    expect(endedWhy({ facts: [fact] }, "fox")).toBe("T3 is done")
    expect(endedWhy({ facts: [fact], turns: [turn("fox", 90), turn("fox", 120, "s2")] }, "fox")).toBeNull()
    expect(endedWhy({ facts: [fact], turns: [turn("fox", 90), turn("fox", 120), turn("fox", 130)] }, "fox")).toBeNull()
    expect(endedWhy({ facts: [fact] }, "owl")).toBeNull()
  })

  test("the turn it was in when it was ended doesn't bring it back; joining again does", () => {
    expect(endedWhy({ facts: [fact], turns: [turn("fox", 120)] }, "fox")).toBe("T3 is done")
    expect(endedWhy({ facts: [fact], turns: [turn("fox", 90), turn("fox", 120)] }, "fox", 50)).toBe("T3 is done")
    expect(endedWhy({ facts: [fact] }, "fox", 110)).toBeNull()
  })
})

describe("an agent whose harness can't work (T686)", () => {
  const limit = "⚠ Individual quota reached. Resets in 72h."
  test("shows what its harness said while it's here and not ended", () => {
    expect(limitOf({ presence: "online", activity: { state: "idle", limit } })).toBe(limit)
    expect(limitOf({ presence: "offline", activity: { state: "idle", limit } })).toBeNull()
    expect(limitOf({ presence: "online", activity: { state: "idle", limit } }, true)).toBeNull()
    expect(limitOf({ presence: "online", activity: { state: "working" } })).toBeNull()
  })
})

describe("the role chips start what the routing says", () => {
  test("each chip shows its role's routed model, else the default role's, else Claude", () => {
    const facts = [
      { key: "role.coder", value: "codex gpt-5 high", by: "jow", at: 1 },
      { key: "role.default", value: "opencode", by: "jow", at: 1 },
    ]
    const chips = spawnChips(facts)
    expect(chips.map((c) => c.role)).toEqual(["coder", "reviewer", "tester", "researcher", "designer"])
    expect(chips[0]).toEqual({ role: "coder", harness: "codex", model: "gpt-5", effort: "high" })
    expect(chips[1]).toEqual({ role: "reviewer", harness: "opencode" })
    expect(spawnChips(undefined)[0]).toEqual({ role: "coder", harness: "claude" })
  })
})
