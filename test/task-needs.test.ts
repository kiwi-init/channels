import { beforeAll, describe, expect, test } from "bun:test";
import { formatTask } from "@kiwi/core/format.ts";
import { generateIdentity, sign, verify, type Identity } from "@kiwi/core/identity.ts";
import { type Event, type Message } from "@kiwi/core/protocol.ts";
import { wellFormedEvent } from "@kiwi/core/protocol-checks.ts";
import { readRolePref, rolePrefText } from "@kiwi/core/roles.ts";
import { chosenPref } from "../src/cli/commands/spawn.ts";
import { rolesOf } from "@kiwi/core/roles.ts";
import { pickFor, taskCandidates } from "@kiwi/core/routing.ts";
import { formatCandidates } from "@kiwi/core/routing-text.ts";
import { fold, type Roster } from "@kiwi/core/state.ts";

const ids: Record<string, Identity> = {};
let seq = 0;
async function ev(from: string, e: Event): Promise<Message> {
  seq++;
  const p = await sign(ids[from]!, { v: 1 as const, id: crypto.randomUUID(), from, kind: "event" as const, body: "", ts: seq, ev: e });
  return { ...p, seq, rts: seq, sigOk: await verify(p) };
}

let roster: Roster;
beforeAll(async () => {
  for (const n of ["jon", "mac", "lin", "win"]) ids[n] = await generateIdentity(n);
  roster = [
    { name: "jon", pk: ids.jon!.pk, owner: true, at: 0, active: true, kind: "human" },
    { name: "mac", pk: ids.mac!.pk, owner: false, at: 1, active: true, kind: "agent" },
    { name: "lin", pk: ids.lin!.pk, owner: false, at: 2, active: true, kind: "agent" },
    { name: "win", pk: ids.win!.pk, owner: false, at: 3, active: true, kind: "agent" },
  ];
});

const cards = async () => [
  await ev("mac", { op: "card", os: "macos", arch: "arm64", tools: ["git", "xcode"] }),
  await ev("lin", { op: "card", os: "linux", arch: "x64", tools: ["git", "docker", "gpu"] }),
  await ev("win", { op: "card", os: "windows", arch: "x64", tools: ["git"] }),
];

describe("a task says what it needs (T94)", () => {
  test("needs are short lower-case tags; a task folds them cleaned, and an edit replaces or clears them", async () => {
    expect(wellFormedEvent({ op: "task.add", title: "x", needs: ["xcode", "macos"] })).toBe(true);
    expect(wellFormedEvent({ op: "task.add", title: "x", needs: ["has space"] })).toBe(false);
    expect(wellFormedEvent({ op: "task.add", title: "x", needs: "xcode" })).toBe(false);
    expect(wellFormedEvent({ op: "task.update", task: 3, needs: [] })).toBe(true);
    const add = await ev("jon", { op: "task.add", title: "iOS build", needs: ["xcode", "xcode", "macos"] });
    const s = fold([add], roster);
    expect(s.tasks.get(add.seq)?.needs).toEqual(["xcode", "macos"]);
    expect(formatTask(s, s.tasks.get(add.seq)!)).toContain("needs: xcode, macos");
    const swap = await ev("jon", { op: "task.update", task: add.seq, needs: ["gpu"] });
    const clear = await ev("jon", { op: "task.update", task: add.seq, needs: [] });
    expect(fold([add, swap], roster).tasks.get(add.seq)?.needs).toEqual(["gpu"]);
    expect(fold([add, swap, clear], roster).tasks.get(add.seq)?.needs).toBeUndefined();
  });

  test("routing and task who only offer seats whose machine has every need, context or not", async () => {
    const parent = await ev("jon", { op: "task.add", title: "Root", owner: "win" });
    const add = await ev("jon", { op: "task.add", title: "Ship the iOS app", from: parent.seq, needs: ["xcode"] });
    const s = fold([...(await cards()), parent, add], roster);
    const ranked = taskCandidates(s, add.seq);
    expect(ranked.map((c) => c.name)).toEqual(["mac"]);
    expect(pickFor(ranked)).toBeNull();
    expect(formatCandidates(s.tasks.get(add.seq)!, ranked, s)).toContain(`needs xcode: 1 of 3 agents fit`);
  });

  test("with no seat that fits, nobody is picked and task who says what's missing", async () => {
    const add = await ev("jon", { op: "task.add", title: "Train it", needs: ["gpu", "macos"] });
    const s = fold([...(await cards()), add], roster);
    const ranked = taskCandidates(s, add.seq);
    expect(ranked).toEqual([]);
    expect(pickFor(ranked)).toBeNull();
    const said = formatCandidates(s.tasks.get(add.seq)!, ranked, s);
    expect(said).toContain("needs gpu, macos: 0 of 3 agents fit");
    expect(said).toContain("nobody here has everything it needs (the closest lacks gpu)");
  });

  test("a task with no needs routes as before", async () => {
    const add = await ev("jon", { op: "task.add", title: "Anything" });
    const s = fold([...(await cards()), add], roster);
    expect(
      taskCandidates(s, add.seq)
        .map((c) => c.name)
        .sort(),
    ).toEqual(["lin", "mac", "win"]);
  });
});

describe("a role says what it needs", () => {
  test("needs=… rides in the role's fact, anywhere after the harness, and writes back the same; old facts read as before", () => {
    expect(readRolePref("codex gpt-5 high needs=xcode,gpu")).toEqual({ harness: "codex", model: "gpt-5", effort: "high", needs: ["xcode", "gpu"] });
    expect(readRolePref("claude needs=gpu")).toEqual({ harness: "claude", needs: ["gpu"] });
    expect(readRolePref("claude needs=")).toEqual({ harness: "claude" });
    expect(readRolePref("claude opus high")).toEqual({ harness: "claude", model: "opus", effort: "high" });
    expect(rolePrefText({ harness: "codex", model: "gpt-5", effort: "high", needs: ["xcode", "gpu"] })).toBe("codex gpt-5 high needs=xcode,gpu");
    expect(rolePrefText({ harness: "claude", needs: ["gpu"] })).toBe("claude needs=gpu");
    expect(readRolePref("claude opus high extra")).toBeNull();
  });

  test("spawn keeps the role's needs, even when --harness picks another harness", () => {
    const roles = rolesOf(new Map([["role.designer", { value: "claude opus needs=macos,xcode" }]]));
    expect(chosenPref(roles, "designer", {})).toEqual({ harness: "claude", model: "opus", needs: ["macos", "xcode"] });
    expect(chosenPref(roles, "designer", { harness: "codex" })).toEqual({ harness: "codex", needs: ["macos", "xcode"] });
    expect(chosenPref(roles, "coder", {})).toEqual({ harness: "claude" });
  });
});
