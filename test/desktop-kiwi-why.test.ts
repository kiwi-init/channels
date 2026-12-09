import { describe, expect, test } from "bun:test";
import { kiwiWhy } from "../desktop/src/ipc/kiwi.ts";

describe("a kiwi command the app runs says why it failed", () => {
  test("kiwi's own words win", () => {
    expect(kiwiWhy({ code: 1, killed: false }, "kiwi: no such seat\n", 15_000)).toBe("kiwi: no such seat\n");
  });

  test("a timeout or a binary that can't run is named instead of an empty reason", () => {
    expect(kiwiWhy({ killed: true }, "", 45_000)).toBe("kiwi didn't answer within 45s");
    expect(kiwiWhy({ code: "ENOENT", killed: false }, "", 15_000)).toBe("kiwi couldn't run (ENOENT)");
  });

  test("a clean run or a plain exit code adds nothing", () => {
    expect(kiwiWhy(null, "", 15_000)).toBe("");
    expect(kiwiWhy({ code: 2, killed: false }, "", 15_000)).toBe("");
  });
});
