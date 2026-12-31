import { describe, expect, test } from "bun:test"
import { checksSummary, ciOf, matches } from "~/github/groups"
import type { PullRequest } from "~/model"

const pr = (number: number, over: Partial<PullRequest> = {}): PullRequest => ({
  repo: "o/r",
  number,
  title: `PR ${number}`,
  url: `https://github.com/o/r/pull/${number}`,
  state: "open",
  checks: "none",
  ...over,
})

describe("what the GitHub panel says about a PR", () => {
  test("a PR's CI is failing, running, ready or none; a required check not started counts as running", () => {
    const prs = [
      pr(1, { checks: "pass", ticks: { passed: 3, running: 0, failed: [] } }),
      pr(2, { checks: "pass", ticks: { passed: 2, running: 1, failed: [] } }),
      pr(3, { checks: "fail", ticks: { passed: 1, running: 0, failed: ["unit"] } }),
      pr(4),
      pr(5, { state: "merged", checks: "pass" }),
    ]
    expect(prs.map(ciOf)).toEqual(["ready", "running", "fail", "none", "ready"])
  })

  test("the filter matches every word against title, #number, author, branch and repo", () => {
    const p = pr(45, { title: "Shrink the bundle", by: "win-bot", branch: "T11-first-load" })
    expect(matches(p, "")).toBe(true)
    expect(matches(p, "#45")).toBe(true)
    expect(matches(p, "shrink WIN")).toBe(true)
    expect(matches(p, "first-load")).toBe(true)
    expect(matches(p, "shrink linux")).toBe(false)
  })

  test("the checks heading counts each state", () => {
    expect(
      checksSummary([
        { name: "a", state: "fail", word: "failed" },
        { name: "b", state: "waiting", word: "queued" },
        { name: "c", state: "running", word: "running" },
        { name: "d", state: "pass", word: "passed" },
        { name: "e", state: "skipped", word: "skipped" },
      ])
    ).toBe("1 failed · 2 running · 1 passed · 1 skipped")
  })
})
