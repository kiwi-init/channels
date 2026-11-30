import { describe, expect, test } from "bun:test";

import { COLORS } from "@kiwi/core/protocol.ts";

import { agentColor, agentColors, avatarIndex, withAgentColors } from "./avatar-pick";

describe("avatarIndex", () => {
  test("is the same robot for the same name, every time", () => {
    expect(avatarIndex("otter-gentle", 12)).toBe(avatarIndex("otter-gentle", 12));
  });

  test("stays inside the set", () => {
    for (const name of ["a", "kiwi-sh", "merge-bus", "deepseek-one", "", "名前"]) {
      const i = avatarIndex(name, 12);
      expect(i).toBeGreaterThanOrEqual(0);
      expect(i).toBeLessThan(12);
    }
    expect(avatarIndex("anything", 0)).toBe(0);
  });

  test("spreads a channel's agents over the set", () => {
    const names = ["kiwi-sh", "merge-bus", "kiwi-browser", "deepseek-one", "deepseek-two", "claude-3", "otter-gentle", "heron-calm"];
    expect(new Set(names.map((n) => avatarIndex(n, 12))).size).toBeGreaterThanOrEqual(5);
  });
});

describe("agentColor", () => {
  const keys = ["kiwi-sh", "merge-bus", "kiwi-browser", "deepseek-one", "deepseek-two", "claude-3", "otter-gentle", "heron-calm"];

  test("is a palette colour, the same one for the same key every time", () => {
    for (const k of keys) {
      expect(COLORS).toContain(agentColor(k));
      expect(agentColor(k)).toBe(agentColor(k));
    }
  });

  test("gives a channel's agents several colours", () => {
    expect(new Set(keys.map(agentColor)).size).toBeGreaterThanOrEqual(4);
  });
});

describe("agentColors: no two agents in a channel share a colour while one is left (T623)", () => {
  test("win and nova's names give the same colour, so the one that joined later wears another", () => {
    expect(agentColor("win")).toBe(agentColor("nova"));
    const worn = agentColors([
      { name: "nova", joined: 2 },
      { name: "win", joined: 1 },
    ]);
    expect(worn.get("win")).toBe(agentColor("win"));
    expect(COLORS).toContain(worn.get("nova")!);
    expect(worn.get("nova")).not.toBe(worn.get("win"));
  });

  test("an agent that joins later never recolours the ones before it", () => {
    const before = [
      { name: "pixel", joined: 1 },
      { name: "sage", joined: 2 },
      { name: "win", joined: 3 },
    ];
    const was = agentColors(before);
    const now = agentColors([...before, { name: "scout", joined: 4 }]);
    for (const a of before) expect(now.get(a.name)).toBe(was.get(a.name)!);
    expect(new Set(now.values()).size).toBe(4);
  });

  test("a picked colour is taken: an agent whose name gives it wears another, and the picked one keeps its own", () => {
    const worn = agentColors([
      { name: "win", joined: 2 },
      { name: "atlas", joined: 1, color: agentColor("win") },
    ]);
    expect(worn.has("atlas")).toBe(false);
    expect(worn.get("win")).not.toBe(agentColor("win"));
  });

  test("ten agents wear the ten colours; past ten they repeat, still from the palette", () => {
    const agents = Array.from({ length: 12 }, (_, i) => ({ name: `agent-${i}`, joined: i }));
    const worn = agentColors(agents);
    expect(new Set(agents.slice(0, 10).map((a) => worn.get(a.name))).size).toBe(10);
    for (const a of agents) expect(COLORS).toContain(worn.get(a.name)!);
  });

  test("the same colours whatever order the list comes in", () => {
    const agents = ["pixel", "sage", "scout", "lead", "otter", "win", "nova"].map((name, i) => ({ name, joined: i }));
    expect([...agentColors([...agents].reverse())].sort()).toEqual([...agentColors(agents)].sort());
  });

  test("withAgentColors gives an auto colour only to agents nobody picked one for", () => {
    const people = withAgentColors([
      { name: "jow", kind: "human", joined: 0 },
      { name: "win", kind: "agent", joined: 1 },
      { name: "nova", kind: "agent", joined: 2, color: "teal" as const },
    ]);
    expect(people.map((p) => p.autoColor)).toEqual([undefined, agentColor("win"), undefined]);
  });
});
