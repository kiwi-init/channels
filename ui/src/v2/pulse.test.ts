import "~/i18n/en/v2"
import { describe, expect, test } from "bun:test"
import { pulseWords } from "~/v2/pulse"

describe("the orchestrator's pulse line", () => {
  test("shows what it's doing, but a screen reader only hears when its state changes", () => {
    const a = pulseWords("working", "atlas", "running Edit")
    const b = pulseWords("working", "atlas", "running Read")
    expect(a.shown).toBe("atlas · running Edit")
    expect(a.spoken).toBe(b.spoken)
    expect(pulseWords("listening", "atlas").spoken).not.toBe(a.spoken)
  })
  test("other states say the same thing on screen and aloud", () => {
    for (const p of ["listening", "asleep", "unsure", "off"] as const) {
      const w = pulseWords(p, "atlas")
      expect(w.spoken).toBe(w.shown)
      expect(w.shown).toContain("atlas")
    }
  })
})
