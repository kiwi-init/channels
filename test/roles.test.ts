import { describe, expect, test } from "bun:test";
import { prefFor, readRolePref, rolePrefText, rolesOf } from "@kiwi/core/roles.ts";

describe("role preferences", () => {
  test("a preference reads harness, model and effort, and writes back the same", () => {
    expect(readRolePref("codex gpt-6 high")).toEqual({ harness: "codex", model: "gpt-6", effort: "high" });
    expect(readRolePref("claude")).toEqual({ harness: "claude" });
    expect(readRolePref("claude - max")).toEqual({ harness: "claude", effort: "max" });
    expect(rolePrefText({ harness: "claude", effort: "max" })).toBe("claude - max");
    expect(rolePrefText({ harness: "codex", model: "gpt-6" })).toBe("codex gpt-6");
  });

  test("anything else isn't one", () => {
    expect(readRolePref("")).toBeNull();
    expect(readRolePref("cursor")).toBeNull();
    expect(readRolePref("gemini")).toBeNull();
    expect(readRolePref("codex a b c")).toBeNull();
    expect(readRolePref("codex $(rm)")).toBeNull();
  });

  test("facts named role.<name> make the roles, and an unknown role falls back to default", () => {
    const facts = new Map([
      ["role.default", { value: "claude" }],
      ["role.reviewer", { value: "codex gpt-6 high" }],
      ["role.Bad", { value: "claude" }],
      ["role.tester", { value: "nope" }],
      ["docs/branch", { value: "x" }],
    ]);
    const roles = rolesOf(facts);
    expect([...roles.keys()].sort()).toEqual(["default", "reviewer"]);
    expect(prefFor(roles, "reviewer")?.harness).toBe("codex");
    expect(prefFor(roles, "designer")?.harness).toBe("claude");
    expect(prefFor(new Map(), "coder")).toBeNull();
  });
});
