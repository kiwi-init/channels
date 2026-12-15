import { describe, expect, test } from "bun:test";
import { isMemoryKey, isSettingKey, isTopic, memoryIndex, memoryOf, MEMORY_RULE, nearTopics, readsAsMemory, SETTING_KEYS, SETTING_PREFIXES, summaryOf, topicOf } from "@kiwi/core/memory.ts";
import { endedKey } from "@kiwi/core/finished.ts";
import { AREA_FACT, ROLE_FACT, ROUTE_FACT } from "@kiwi/core/roles.ts";
import { RAN_FACT, SCHEDULE_FACT } from "@kiwi/core/schedules.ts";
import { leadCheckpointKey } from "@kiwi/core/state.ts";
import { briefText } from "../src/brief.ts";

const facts = new Map([
  ["memory.release-flow", { value: "# Release flow\nTag RCs on v2, never main.", by: "atlas", ts: 20 }],
  ["memory.prefs", { value: "Jonatas wants results, not questions.", by: "maya", ts: 30 }],
  ["memory.Bad Topic", { value: "x", by: "atlas", ts: 40 }],
  ["staging", { value: "https://staging", by: "win", ts: 50 }],
  ["role.reviewer", { value: "codex", by: "win", ts: 60 }],
]);

describe("project memory", () => {
  test("notes are memory.<topic> facts and older plain notes, newest first; settings aren't notes", () => {
    const notes = memoryOf(facts);
    expect(notes.map((n) => n.topic)).toEqual(["staging", "prefs", "release-flow"]);
    expect(notes[0]).toMatchObject({ topic: "staging", key: "staging", text: "https://staging" });
    expect(notes[1]?.key).toBe("memory.prefs");
    expect(isMemoryKey("memory.prefs")).toBe(true);
    expect(isMemoryKey("staging")).toBe(false);
    expect(isMemoryKey("memory.Bad Topic")).toBe(false);
    expect(readsAsMemory("staging")).toBe(true);
    expect(readsAsMemory("role.reviewer")).toBe(false);
  });

  test("an older plain note reads under its key as a topic, and a memory note on that topic wins", () => {
    const old = new Map([
      ["release.date", { value: "Friday", by: "win", ts: 5, expires: 99 }],
      ["memory.prefs", { value: "new", by: "maya", ts: 2 }],
      ["Prefs", { value: "old", by: "maya", ts: 1 }],
    ]);
    expect(memoryOf(old)).toEqual([
      { topic: "release-date", key: "release.date", text: "Friday", by: "win", ts: 5, expires: 99 },
      { topic: "prefs", key: "memory.prefs", text: "new", by: "maya", ts: 2 },
    ]);
  });

  test("the setting keys kept out of memory match the keys the app writes", () => {
    for (const key of [`${ROLE_FACT}x`, `${ROUTE_FACT}x`, `${AREA_FACT}x`, `${SCHEDULE_FACT}x`, `${RAN_FACT}x`, endedKey("x"), leadCheckpointKey("x"), "answering #3", "flow", "next"])
      expect(isSettingKey(key)).toBe(true);
    expect(SETTING_PREFIXES.length + SETTING_KEYS.length).toBe(10);
    expect(isSettingKey("staging")).toBe(false);
  });

  test("a topic is typed loosely and stored as a short slug", () => {
    expect(topicOf("Release Flow!")).toBe("release-flow");
    expect(topicOf("  --x--  ")).toBe("x");
    expect(isTopic("release-flow")).toBe(true);
    expect(isTopic("-x")).toBe(false);
    expect(isTopic("a".repeat(49))).toBe(false);
  });

  test("the index shows each note's first line, without a heading's marks", () => {
    expect(summaryOf("\n# Release flow\nTag RCs")).toBe("Release flow");
    const index = memoryIndex(memoryOf(facts));
    expect(index[0]).toContain("project memory (3 notes;");
    expect(index[3]).toBe("  release-flow: Release flow (atlas)");
    expect(memoryIndex([])).toEqual([]);
  });

  test("a topic that isn't there points at the notes that share a word with it, closest first", () => {
    const topics = ["release-flow", "release-notes-flow", "prefs", "deploy"];
    expect(nearTopics("release", topics)).toEqual(["release-flow", "release-notes-flow"]);
    expect(nearTopics("notes-flow", topics)).toEqual(["release-notes-flow", "release-flow"]);
    expect(nearTopics("pref", topics)).toEqual(["prefs"]);
    expect(nearTopics("staging", topics)).toEqual([]);
    expect(nearTopics("release-flow", ["release-flow"])).toEqual([]);
    expect(nearTopics("a", ["a-1", "a-2", "a-3", "a-4"])).toHaveLength(3);
  });

  test("every agent that can post is told to read and save memory", () => {
    const b = { alias: "app", agent: "ivy", mc: "kiwi", listen: "kiwi listen" };
    expect(briefText(b)).toContain(MEMORY_RULE("kiwi"));
    expect(briefText({ ...b, scopes: [] })).not.toContain("kiwi memory");
  });
});
