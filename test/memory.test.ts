import { describe, expect, test } from "bun:test";
import { isMemoryKey, isTopic, memoryIndex, memoryOf, MEMORY_RULE, nearTopics, summaryOf, topicOf } from "@kiwi/core/memory.ts";
import { briefText } from "../src/brief.ts";

const facts = new Map([
  ["memory.release-flow", { value: "# Release flow\nTag RCs on v2, never main.", by: "atlas", ts: 20 }],
  ["memory.prefs", { value: "Jonatas wants results, not questions.", by: "maya", ts: 30 }],
  ["memory.Bad Topic", { value: "x", by: "atlas", ts: 40 }],
  ["staging", { value: "https://staging", by: "win", ts: 50 }],
]);

describe("project memory", () => {
  test("notes are memory.<topic> facts, newest first, and other facts aren't notes", () => {
    const notes = memoryOf(facts);
    expect(notes.map((n) => n.topic)).toEqual(["prefs", "release-flow"]);
    expect(isMemoryKey("memory.prefs")).toBe(true);
    expect(isMemoryKey("staging")).toBe(false);
    expect(isMemoryKey("memory.Bad Topic")).toBe(false);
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
    expect(index[0]).toContain("project memory (2 notes;");
    expect(index[2]).toBe("  release-flow: Release flow (atlas)");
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
