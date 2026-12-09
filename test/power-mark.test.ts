import { describe, expect, test } from "bun:test";
import { powerOf, powerScript } from "../desktop/src/power-mark.ts";

describe("a hot Mac swaps the springs for a short ease-out", () => {
  test("serious and critical thermal states are low power, the rest full", () => {
    expect(["serious", "critical"].map(powerOf)).toEqual(["low", "low"]);
    expect(["nominal", "fair", "unknown", ""].map(powerOf)).toEqual(["full", "full", "full", "full"]);
  });

  test("the mark the page gets sets data-power and nothing else", () => {
    expect(powerScript("critical")).toBe('document.documentElement.dataset.power = "low"');
    expect(powerScript('"; alert(1); "')).toBe('document.documentElement.dataset.power = "full"');
  });
});
