import { describe, expect, test } from "bun:test";
import { areasOfRoles, balanced, prefFor, ranked, readAreas, roleForAreas, readRolePref, readRoute, roleModels, rolePrefText, rolesOf, routeText, withModels } from "@kiwi/core/roles.ts";
import { roleBrief, rolesLine } from "../src/headless/brief.ts";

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
    expect(readRolePref("zcode")).toBeNull();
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

describe("a role holds several models, each with a priority", () => {
  test("models are split by |, with p=N for the priority, and write back the same", () => {
    const text = "claude opus high needs=gpu | codex gpt-6 p=2 | claude sonnet p=2";
    const pref = readRolePref(text);
    expect(pref).toEqual({
      harness: "claude",
      model: "opus",
      effort: "high",
      needs: ["gpu"],
      more: [
        { harness: "codex", model: "gpt-6", priority: 2 },
        { harness: "claude", model: "sonnet", priority: 2 },
      ],
    });
    expect(rolePrefText(pref!)).toBe(text);
    expect(roleModels(pref!).map((m) => m.model)).toEqual(["opus", "gpt-6", "sonnet"]);
    expect(withModels(roleModels(pref!), pref!.needs)).toEqual(pref);
    expect(readRolePref("claude - max p=3")).toEqual({ harness: "claude", effort: "max", priority: 3 });
  });

  test("a bad model, priority or empty part spoils the whole role", () => {
    expect(readRolePref("claude | zcode")).toBeNull();
    expect(readRolePref("claude |")).toBeNull();
    expect(readRolePref("claude p=0")).toBeNull();
    expect(readRolePref("claude p=two")).toBeNull();
    expect(readRolePref("claude p=1 p=2")).toBeNull();
  });

  test("the lowest priority goes first, and models that share it share the load", () => {
    const models = roleModels(readRolePref("claude opus | codex gpt-6 | claude sonnet p=2")!);
    const load = (busy: Record<string, number>) => (m: { model?: string }) => busy[m.model ?? ""] ?? 0;
    expect(balanced(models, () => true, load({}))?.model).toBe("opus");
    expect(balanced(models, () => true, load({ opus: 2, "gpt-6": 1 }))?.model).toBe("gpt-6");
    expect(balanced(models, () => true, load({ opus: 1, "gpt-6": 1 }))?.model).toBe("opus");
    expect(balanced(models, (m) => m.harness !== "claude", load({ "gpt-6": 9 }))?.model).toBe("gpt-6");
    expect(balanced(models, (m) => m.harness === "claude", load({ opus: 9 }))?.model).toBe("opus");
    expect(balanced(models, () => false, load({}))).toBeNull();
  });
});

describe("role routes", () => {
  test("a route reads names in order, without @, repeats or junk", () => {
    expect(readRoute("sumi flint")).toEqual(["sumi", "flint"]);
    expect(readRoute(" @sumi,flint , sumi  @flint ")).toEqual(["sumi", "flint"]);
    expect(readRoute("")).toEqual([]);
    expect(readRoute("sumi $(rm) -x")).toEqual(["sumi"]);
  });

  test("and writes back the same", () => {
    expect(routeText(["@sumi", "flint", "sumi"])).toBe("sumi flint");
    expect(routeText([])).toBe("");
    expect(readRoute(routeText(["flint", "sumi"]))).toEqual(["flint", "sumi"]);
  });
});

describe("a model can cap how many of it run at once", () => {
  test("max=N reads and writes back, and a bad cap spoils the role", () => {
    const text = "claude opus max=2 | codex gpt-6 p=2 max=4";
    expect(readRolePref(text)).toEqual({ harness: "claude", model: "opus", max: 2, more: [{ harness: "codex", model: "gpt-6", priority: 2, max: 4 }] });
    expect(rolePrefText(readRolePref(text)!)).toBe(text);
    expect(readRolePref("claude max=0")).toBeNull();
    expect(readRolePref("claude max=1 max=2")).toBeNull();
    expect(readRolePref("claude max=lots")).toBeNull();
  });

  test("a model at its cap is skipped, so the work overflows to the next priority", () => {
    const models = roleModels(readRolePref("claude opus max=2 | codex gpt-6 p=2")!);
    const load = (busy: Record<string, number>) => (m: { model?: string }) => busy[m.model ?? ""] ?? 0;
    expect(balanced(models, () => true, load({ opus: 1 }))?.model).toBe("opus");
    expect(balanced(models, () => true, load({ opus: 2 }))?.model).toBe("gpt-6");
    expect(ranked(models, () => true, load({})).map((m) => m.model)).toEqual(["opus", "gpt-6"]);
    expect(ranked(roleModels(readRolePref("claude opus max=1")!), () => true, load({ opus: 1 }))).toEqual([]);
  });
});

describe("the orchestrator's brief lists the project's roles", () => {
  test("each role says who goes first and which models follow, and custom roles are called out", () => {
    const facts = new Map([
      ["role.default", { value: "claude" }],
      ["role.security", { value: "codex gpt-6 high max=1 | claude opus p=2" }],
      ["route.security", { value: "sumi" }],
    ]);
    const line = rolesLine({ facts } as never);
    expect(line).toContain("- default: then claude");
    expect(line).toContain("- security: first @sumi; then codex gpt-6 high max=1 | claude opus p=2");
    expect(line).toContain("Give work that fits security to that role");
    expect(rolesLine({ facts: new Map() } as never)).toBe("");
  });

  test("a role's brief reaches the orchestrator and the agent started for it", () => {
    const facts = new Map([
      ["role.security", { value: "claude" }],
      ["brief.security", { value: "  someone who checks auth\n and payments for security holes " }],
      ["areas.security", { value: "src/auth src/payments" }],
      ["brief.docs", { value: "keeps the docs in step" }],
    ]);
    const line = rolesLine({ facts } as never);
    expect(line).toContain('- security: "someone who checks auth and payments for security holes"; takes work in src/auth, src/payments; then claude');
    expect(line).toContain('- docs: "keeps the docs in step"');
    expect(line).toContain("the words in quotes are what people said each role is for");
    expect(roleBrief({ facts } as never, "security")).toBe(
      'You were started for the security role. People said it\'s for: "someone who checks auth and payments for security holes" It takes the work in src/auth, src/payments.',
    );
    expect(roleBrief({ facts } as never, "coder")).toBe("");
    expect(roleBrief({ facts } as never, undefined)).toBe("");
  });
});

describe("a role can take the work in some folders", () => {
  test("areas read as clean folders, and the deepest matching role wins", () => {
    expect(readAreas("./src/relay/, ios  ../x src/relay")).toEqual(["src/relay", "ios"]);
    const byRole = areasOfRoles(
      new Map([
        ["areas.security", { value: "src/relay src/auth" }],
        ["areas.mobile", { value: "ios android" }],
        ["areas.relay-perf", { value: "src/relay/worker" }],
      ]),
    );
    expect(roleForAreas(byRole, ["ios/engine"])).toEqual({ role: "mobile", areas: ["ios"] });
    expect(roleForAreas(byRole, ["src/relay/worker"])?.role).toBe("relay-perf");
    expect(roleForAreas(byRole, ["src/relay"])?.role).toBe("relay-perf");
    expect(roleForAreas(byRole, ["src/auth/keys"])).toEqual({ role: "security", areas: ["src/auth"] });
    expect(roleForAreas(byRole, ["ui/src"])).toBeNull();
  });
});
