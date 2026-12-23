import "~/i18n/en/v2"
import { describe, expect, test } from "bun:test"
import { pulseWords } from "~/v2/pulse"

describe("the orchestrator's pulse line", () => {
  test("shows what it's doing, but a screen reader only hears when its state changes", () => {
    const a = pulseWords({ kind: "working", text: "running Edit" }, "atlas")
    const b = pulseWords({ kind: "working", text: "running Read" }, "atlas")
    expect(a.shown).toBe("atlas · running Edit")
    expect(a.spoken).toBe(b.spoken)
    expect(pulseWords({ kind: "listening" }, "atlas").spoken).not.toBe(a.spoken)
  })
  test("other states say the same thing on screen and aloud", () => {
    for (const kind of ["listening", "asleep", "unsure", "off", "deaf", "stopped"] as const) {
      const w = pulseWords({ kind }, "atlas")
      expect(w.spoken).toBe(w.shown)
      expect(w.shown).toContain("atlas")
    }
  })
})
