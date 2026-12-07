import { describe, expect, test } from "bun:test";
import { readAgentStart, readStarted, spawnArgs } from "@kiwi/core/agent-start.ts";

const start = { code: "mc2-abc-def", handle: "warm-puma", folder: "~/code/app", invite: "tok", harness: "claude", nick: "Coordinator", relay: "http://127.0.0.1:8787" };

describe("the app starting an agent on this computer", () => {
  test("a well-formed start becomes kiwi spawn's arguments", () => {
    expect(spawnArgs(start)).toEqual([
      "spawn",
      "--code",
      "mc2-abc-def",
      "--as",
      "warm-puma",
      "--folder",
      "~/code/app",
      "--invite",
      "tok",
      "--harness",
      "claude",
      "--nick",
      "Coordinator",
      "--relay",
      "http://127.0.0.1:8787",
      "--json",
    ]);
  });

  test("anything off is refused before a command runs", () => {
    expect(readAgentStart({ ...start, harness: "cursor" })).toBeNull();
    expect(readAgentStart({ ...start, handle: "a b" })).toBeNull();
    expect(readAgentStart({ ...start, folder: "x\ny" })).toBeNull();
    expect(readAgentStart({ ...start, model: "$(rm -rf)" })).toBeNull();
    expect(readAgentStart({ ...start, relay: "file:///etc" })).toBeNull();
    expect(spawnArgs(null)).toBeNull();
  });

  test("the JSON line kiwi spawn prints reads back; anything else is a failed start", () => {
    expect(readStarted('starting…\n{"handle":"warm-puma","dir":"/x","place":"kiwi:2"}\n')).toEqual({ handle: "warm-puma", dir: "/x", place: "kiwi:2" });
    expect(readStarted("kiwi: tmux isn't installed")).toBeNull();
  });
});
