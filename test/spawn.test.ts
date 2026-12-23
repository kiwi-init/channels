import { describe, expect, test } from "bun:test";
import { rolesOf } from "@kiwi/core/roles.ts";
import { JOIN_FIRST, joinFirst } from "../src/cli/commands/run.ts";
import { carried, chosenPref, fullModels, loadOf, pickModel, pickModels, routedFor, routeLine, spawnArgv, spawnEnv, spawnScript } from "../src/cli/commands/spawn.ts";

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

  test("a harness kiwi can't start is refused, and a role set to one falls back to the default", () => {
    expect(chosenPref(roles, undefined, { harness: "zcode" })).toContain("claude, codex, agy, opencode, kimi, grok, cursor, mimo, pi, mcode");
    expect(chosenPref(roles, undefined, { harness: "gemini" })).toContain("not gemini");
    expect(chosenPref(roles, "researcher", {})).toEqual({ harness: "claude" });
  });
});

describe("kiwi spawn balances a role's models", () => {
  const multi = rolesOf(new Map([["role.coder", { value: "claude opus | codex gpt-6 | claude sonnet p=2" }]]));
  const member = (name: string, harness: string, model: string) => [name, { name, active: true, kind: "agent", owner: false, runs: { harness, model } }] as const;

  test("the role's models ride along unless a flag picks one", () => {
    expect(chosenPref(multi, "coder", {})).toEqual({
      harness: "claude",
      model: "opus",
      more: [
        { harness: "codex", model: "gpt-6" },
        { harness: "claude", model: "sonnet", priority: 2 },
      ],
    });
    expect(chosenPref(multi, "coder", { model: "haiku" })).toEqual({ harness: "claude", model: "haiku" });
  });

  test("the first priority's least busy model starts, and a later one only when none of the first is installed", () => {
    const pref = chosenPref(multi, "coder", {}) as Exclude<ReturnType<typeof chosenPref>, string>;
    const state = {
      lead: "lead",
      members: new Map([member("a", "claude-code", "opus"), member("b", "claude-code", "opus"), member("c", "codex", "gpt-6"), member("lead", "claude-code", "opus")]),
    } as never;
    expect(pickModel(pref, () => true, loadOf(state))).toEqual({ harness: "codex", model: "gpt-6" });
    expect(pickModel(pref, (h) => h === "claude", loadOf(state))).toEqual({ harness: "claude", model: "opus" });
    expect(pickModel(pref, () => false, loadOf(state))).toBeNull();
    expect(
      pickModel(
        { harness: "claude" },
        () => true,
        () => 0,
      ),
    ).toEqual({ harness: "claude" });
  });
});

describe("kiwi spawn falls over to the next model and respects caps", () => {
  const capped = rolesOf(new Map([["role.coder", { value: "claude opus max=1 | codex gpt-6 | claude sonnet p=2" }]]));
  const member = (name: string, harness: string, model: string) => [name, { name, active: true, kind: "agent", owner: false, runs: { harness, model } }] as const;
  const pref = chosenPref(capped, "coder", {}) as Exclude<ReturnType<typeof chosenPref>, string>;

  test("every usable model comes back in the order spawn tries them, so a failed start moves on to the next", () => {
    const idle = { lead: "lead", members: new Map() } as never;
    expect(pickModels(pref, () => true, loadOf(idle)).map((m) => m.model)).toEqual(["opus", "gpt-6", "sonnet"]);
    expect(pickModels(pref, (h) => h === "claude", loadOf(idle)).map((m) => m.model)).toEqual(["opus", "sonnet"]);
  });

  test("a model at its cap is left out, and when all are full spawn says which", () => {
    const busy = { lead: "lead", members: new Map([member("a", "claude-code", "opus")]) } as never;
    expect(pickModels(pref, () => true, loadOf(busy)).map((m) => m.model)).toEqual(["gpt-6", "sonnet"]);
    const one = chosenPref(rolesOf(new Map([["role.coder", { value: "claude opus max=1" }]])), "coder", {}) as Exclude<ReturnType<typeof chosenPref>, string>;
    expect(one.max).toBe(1);
    expect(pickModels(one, () => true, loadOf(busy))).toEqual([]);
    expect(fullModels(one, () => true, loadOf(busy))).toEqual(["Claude Code opus (1 of 1 running)"]);
  });
});

describe("the agent joins, then runs headless", () => {
  test("join with no invite, then exec kiwi run as the same seat, outside the coordinator's session", () => {
    const line = spawnScript(["/usr/bin/kiwi"], { alias: "app", code: "mc2-abc-def", handle: "ivy", nick: "Code reviewer", pref: { harness: "codex", model: "gpt-6", effort: "high" } });
    expect(line).toContain("/usr/bin/kiwi join mc2-abc-def --as ivy --harness codex --timeout 10m --nick 'Code reviewer' --model gpt-6 && exec env");
    expect(line).toContain("/usr/bin/kiwi run --harness codex -c app --as ivy --model gpt-6 --effort high");
    expect(line).toContain("-u CLAUDECODE");
    expect(line).toContain("-u KIWI_HEADLESS");
  });

  test("from the app: no channel alias yet, so kiwi run names its channel by the join code, and the invite rides on the join", () => {
    const line = spawnScript(["kiwi"], { code: "mc2-abc-def", handle: "lead", invite: "tok_1", pref: { harness: "claude" } });
    expect(line).toContain("kiwi join mc2-abc-def --as lead --harness claude --timeout 10m --invite tok_1 --model default &&");
    expect(line).toContain("kiwi run --harness claude --code mc2-abc-def --as lead");
    expect(line).not.toContain(" -c ");
  });
});

describe("Windows has no /bin/sh", () => {
  const plan = { alias: "app", code: "mc2-abc-def", handle: "ivy", nick: "Code reviewer", pref: { harness: "codex" as const, model: "gpt-6", effort: "high" } };

  test("POSIX keeps the sh script", () => {
    const { argv, env } = spawnArgv(["/usr/bin/kiwi"], plan, "linux");
    expect(argv.slice(0, 2)).toEqual(["/bin/sh", "-c"]);
    expect(argv[2]).toBe(spawnScript(["/usr/bin/kiwi"], plan));
    expect(env).toEqual({});
  });

  test("Windows starts kiwi run with no shell, and hands it the join to run first", () => {
    const kiwi = "C:\\Users\\Jo Ann\\.kiwi\\bin\\kiwi.exe";
    const { argv, env } = spawnArgv([kiwi], plan, "win32");
    expect(argv).toEqual([kiwi, "run", "--harness", "codex", "-c", "app", "--as", "ivy", "--model", "gpt-6", "--effort", "high"]);
    expect(JSON.parse(env[JOIN_FIRST]!)).toEqual([kiwi, "join", "mc2-abc-def", "--as", "ivy", "--harness", "codex", "--timeout", "10m", "--nick", "Code reviewer", "--model", "gpt-6"]);
  });

  test("kiwi run runs the join it was handed first, once, and reports its exit", () => {
    const env: Record<string, string | undefined> = { PATH: process.env.PATH, [JOIN_FIRST]: JSON.stringify(["/bin/sh", "-c", "exit 3"]) };
    expect(joinFirst(env)).toBe(3);
    expect(env[JOIN_FIRST]).toBeUndefined();
    expect(joinFirst(env)).toBeNull();
    expect(joinFirst({ [JOIN_FIRST]: JSON.stringify(["/bin/sh", "-c", "exit 0"]), PATH: process.env.PATH })).toBe(0);
  });

  test("Windows drops the coordinator's session markers from the environment, any case", () => {
    const env = spawnEnv({ CLAUDECODE: "1", claude_pid: "7", KIWI_HEADLESS: "1", KIWI_AS: "ivy", Path: "C:\\old", PATH: "C:\\bin;C:\\old" }, "win32");
    expect(env).toEqual({ KIWI_AS: "ivy", PATH: "C:\\bin;C:\\old" });
    expect(spawnEnv({ CLAUDECODE: "1" }, "darwin")).toEqual({ CLAUDECODE: "1" });
  });
});

describe("the window keeps this kiwi's home and relay", () => {
  test("KIWI_HOME and KIWI_RELAY go along, nothing else", () => {
    expect(carried({ KIWI_HOME: "/x", KIWI_RELAY: "http://127.0.0.1:8787", HOME: "/h", KIWI_AS: "lead" })).toEqual({ KIWI_HOME: "/x", KIWI_RELAY: "http://127.0.0.1:8787" });
  });
});

describe("kiwi spawn --role gives the work to a routed agent first", () => {
  const member = (name: string, more: { active?: boolean; kind?: string; owner?: boolean } = {}) => [name, { name, active: true, kind: "agent", ...more }] as const;
  const all = () => true;
  const state = (route: string | undefined, tasks: { owner: string; state: string }[] = [], ended: string[] = []) =>
    ({
      lead: "lead",
      facts: new Map<string, object>([...(route === undefined ? [] : [["route.reviewer", { value: route }] as const]), ...ended.map((n) => [`ended.${n}`, { value: "done", ts: 5 }] as const)]),
      members: new Map([member("lead"), member("sumi"), member("flint"), member("away", { active: false }), member("jo", { kind: "human" })]),
      tasks: new Map(tasks.map((t, i) => [i + 1, { id: i + 1, title: "x", ...t }])),
    }) as unknown as Parameters<typeof routedFor>[0];

  test("the first routed agent that's active and free", () => {
    expect(routedFor(state("sumi flint"), "reviewer", all)).toEqual({ free: "sumi", busy: [], gone: [] });
    expect(routedFor(state("@away, flint sumi"), "reviewer", all)).toEqual({ free: "flint", busy: [], gone: [] });
  });

  test("busy routed agents are named, and nobody free starts a new one", () => {
    expect(routedFor(state("sumi flint", [{ owner: "sumi", state: "doing" }]), "reviewer", all)).toEqual({ free: "flint", busy: ["sumi"], gone: [] });
    expect(
      routedFor(
        state("sumi flint", [
          { owner: "sumi", state: "doing" },
          { owner: "flint", state: "todo" },
        ]),
        "reviewer",
        all,
      ),
    ).toEqual({ busy: ["sumi", "flint"], gone: [] });
    expect(routedFor(state("sumi", [{ owner: "sumi", state: "done" }]), "reviewer", all)).toEqual({ free: "sumi", busy: [], gone: [] });
  });

  test("no route, someone gone, a person or the lead routes nowhere", () => {
    expect(routedFor(state(undefined), "reviewer", all)).toEqual({ busy: [], gone: [] });
    expect(routedFor(state("sumi"), "coder", all)).toEqual({ busy: [], gone: [] });
    expect(routedFor(state("ghost away jo lead"), "reviewer", all)).toEqual({ busy: [], gone: [] });
  });

  test("an ended agent, or one nobody can reach, is passed over: the next name gets the work, or a new agent starts and the reason is told", () => {
    expect(routedFor(state("sumi flint", [], ["sumi"]), "reviewer", all)).toEqual({ free: "flint", busy: [], gone: ["sumi"] });
    expect(routedFor(state("sumi flint"), "reviewer", (n) => n !== "sumi")).toEqual({ free: "flint", busy: [], gone: ["sumi"] });
    const nobody = routedFor(state("sumi flint"), "reviewer", () => false);
    expect(nobody).toEqual({ busy: [], gone: ["sumi", "flint"] });
    expect(routeLine("reviewer", nobody)).toBe("@sumi and @flint are routed for reviewer but ended or can't be reached, so a new agent starts");
    const mixed = routedFor(state("sumi flint", [{ owner: "flint", state: "doing" }]), "reviewer", (n) => n !== "sumi");
    expect(mixed).toEqual({ busy: ["flint"], gone: ["sumi"] });
    expect(routeLine("reviewer", mixed)).toBe("@flint is routed for reviewer but busy; @sumi is routed for reviewer but ended or can't be reached, so a new agent starts");
    expect(routeLine("reviewer", { busy: [], gone: [] })).toBeUndefined();
  });
});
