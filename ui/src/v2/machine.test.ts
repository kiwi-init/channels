import "~/i18n/en/v2"
import { describe, expect, test } from "bun:test"
import { gateOf, machineLine, scoreLine } from "./agents.tsx"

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
