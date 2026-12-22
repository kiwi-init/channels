import "~/i18n/en/v2"

import { describe, expect, test } from "bun:test"
import { CLAUDE_KIT, type Kit } from "@kiwi/core/kits.ts"
import { renderToStaticMarkup } from "react-dom/server"

import type { App } from "~/model"
import { retuned, startsAt, type Chosen } from "~/v2/model-pick"
import { RoleTune } from "~/v2/role-tune"

type Row = App["harnesses"][number]

const CODEX: Kit = {
  models: [
    { id: "big", label: "Big", efforts: ["low", "medium", "ultra"] },
    { id: "small", label: "Small", efforts: ["low", "medium"] },
    { id: "own", label: "own" },
    { id: "plain", label: "Plain", efforts: [] },
  ],
  efforts: [
    { id: "low", label: "Low" },
    { id: "medium", label: "Medium" },
    { id: "ultra", label: "Ultra" },
  ],
  model: "big",
  effort: "ultra",
}

const claude: Row = { id: "claude", label: "Claude Code", installed: true, kit: CLAUDE_KIT }
const codex: Row = { id: "codex", label: "Codex", installed: true, kit: CODEX }

const drawn = (harness: Row | undefined, chosen: Chosen = {}) => renderToStaticMarkup(<RoleTune harness={harness} chosen={chosen} who="Coder" onChange={() => {}} />).replaceAll("&#x27;", "'")

const selected = (html: string) => [...html.matchAll(/<option value="([^"]*)" selected="">([^<]*)</g)].map((m) => `${m[1]}: ${m[2]}`)

const offered = (html: string) => html.split("</select>").map((s) => [...s.matchAll(/<option value="([^"]*)"/g)].map((m) => m[1]))

describe("a role's model and effort in Routing", () => {
  test("a saved model the harness doesn't list is the one shown, not the first of the list", () => {
    const html = drawn(claude, { model: "claude-opus-5-6", effort: "medium" })
    expect(selected(html)).toEqual(["claude-opus-5-6: claude-opus-5-6 (not listed)", "medium: Medium"])
  })

  test("a role that chose nothing shows what the harness starts with", () => {
    expect(selected(drawn(claude))).toEqual(["opus: Opus", "high: High"])
    expect(selected(drawn(codex))).toEqual(["big: Big", "ultra: Ultra"])
  })

  test("only the efforts the shown model takes are offered, and a saved one it doesn't take is still shown", () => {
    expect(offered(drawn(codex, { model: "small" }))[1]).toEqual(["low", "medium"])
    expect(selected(drawn(codex, { model: "small" }))).toEqual(["small: Small", "medium: Medium"])
    expect(selected(drawn(codex, { model: "small", effort: "ultra" }))[1]).toBe("ultra: ultra (not listed)")
    expect(offered(drawn(codex, { model: "own" }))[1]).toEqual(["low", "medium", "ultra"])
  })

  test("a harness whose models can't be read, or are still being read, says so beside what the role saved", () => {
    const pi: Row = { id: "pi", label: "pi", installed: true, kitState: "unreadable" }
    expect(drawn(pi)).toContain("Can't read its models")
    expect(drawn(pi, { model: "x/y", effort: "high" })).toContain("x/y · high")
    expect(drawn({ ...pi, kitState: "asking" })).toContain("Reading its models")
    expect(drawn(undefined)).toBe("")
  })

  test("another model saves the effort then shown: the same one when it takes it, else its usual, or none", () => {
    expect(retuned(CODEX, { model: "big", effort: "ultra" }, "small")).toEqual({ model: "small", effort: "medium" })
    expect(retuned(CODEX, {}, "small")).toEqual({ model: "small", effort: "medium" })
    expect(retuned(CODEX, { model: "big", effort: "low" }, "plain")).toEqual({ model: "plain" })
    expect(retuned(CODEX, { model: "plain" }, "big")).toEqual({ model: "big", effort: "ultra" })
    expect(retuned(CODEX, { model: "big", effort: "low" }, "small")).toEqual({ model: "small", effort: "low" })
    expect(retuned(CODEX, { model: "big", effort: "ultra" }, "own")).toEqual({ model: "own", effort: "ultra" })
    for (const id of ["big", "small", "own", "plain"]) {
      const saved = retuned(CODEX, {}, id)
      expect(startsAt(CODEX, saved).effort).toBe(saved.effort ?? "")
    }
  })
})
