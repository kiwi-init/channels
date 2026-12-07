import { describe, expect, test } from "bun:test";
import { rolesOf } from "@kiwi/core/roles.ts";
import { carried, chosenPref, spawnScript } from "../src/cli/commands/spawn.ts";

const roles = rolesOf(
  new Map([
    ["role.default", { value: "claude" }],
    ["role.reviewer", { value: "codex gpt-6 high" }],
    ["role.researcher", { value: "gemini gemini-3-pro" }],
  ]),
);

describe("kiwi spawn picks what runs from the role", () => {
  test("the role's preference, else the default, else Claude Code", () => {
    expect(chosenPref(roles, "reviewer", {})).toEqual({ harness: "codex", model: "gpt-6", effort: "high" });
    expect(chosenPref(roles, "designer", {})).toEqual({ harness: "claude" });
    expect(chosenPref(new Map(), undefined, {})).toEqual({ harness: "claude" });
  });

  test("flags win, and a new harness drops the role's model and effort", () => {
    expect(chosenPref(roles, "reviewer", { model: "gpt-6-mini" })).toEqual({ harness: "codex", model: "gpt-6-mini", effort: "high" });
    expect(chosenPref(roles, "reviewer", { harness: "claude" })).toEqual({ harness: "claude" });
  });

  test("what a harness can't take is refused", () => {
    expect(chosenPref(roles, "researcher", { effort: "high" })).toContain("drop --effort");
    expect(chosenPref(roles, undefined, { harness: "cursor" })).toContain("claude, codex or gemini");
  });
});

describe("the window joins, then runs the loop", () => {
  test("join with no invite, then exec kiwi loop as the same seat, outside the coordinator's session", () => {
    const line = spawnScript(["/usr/bin/kiwi"], { alias: "app", code: "mc2-abc-def", handle: "ivy", nick: "Code reviewer", pref: { harness: "codex", model: "gpt-6", effort: "high" } });
    expect(line).toContain("/usr/bin/kiwi join mc2-abc-def --as ivy --harness codex --timeout 10m --nick 'Code reviewer' --model gpt-6 && exec env");
    expect(line).toContain("/usr/bin/kiwi loop --harness codex -c app --as ivy --model gpt-6 --effort high");
    expect(line).toContain("-u CLAUDECODE");
  });

  test("from the app: no channel yet, so the loop finds its seat by its folder, and the invite rides on the join", () => {
    const line = spawnScript(["kiwi"], { code: "mc2-abc-def", handle: "lead", invite: "tok_1", pref: { harness: "claude" } });
    expect(line).toContain("kiwi join mc2-abc-def --as lead --harness claude --timeout 10m --invite tok_1 --model default &&");
    expect(line).toContain("kiwi loop --harness claude --as lead");
    expect(line).not.toContain(" -c ");
  });
});

describe("the window keeps this kiwi's home and relay", () => {
  test("KIWI_HOME and KIWI_RELAY go along, nothing else", () => {
    expect(carried({ KIWI_HOME: "/x", KIWI_RELAY: "http://127.0.0.1:8787", HOME: "/h", KIWI_AS: "lead" })).toEqual({ KIWI_HOME: "/x", KIWI_RELAY: "http://127.0.0.1:8787" });
  });
});
