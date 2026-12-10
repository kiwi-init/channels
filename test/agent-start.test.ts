import { describe, expect, test } from "bun:test";
import { readAgentStart, readStarted, spawnArgs, readStopped, readSwitched, stopArgs, switchArgs } from "@kiwi/core/agent-start.ts";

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

  test("a fork's commit becomes --at", () => {
    expect(spawnArgs({ ...start, commit: "0123abcd" })?.slice(-3)).toEqual(["--at", "0123abcd", "--json"]);
  });

  test("anything off is refused before a command runs", () => {
    expect(readAgentStart({ ...start, harness: "zcode" })).toBeNull();
    expect(readAgentStart({ ...start, handle: "--all" })).toBeNull();
    expect(readAgentStart({ ...start, handle: "a b" })).toBeNull();
    expect(readAgentStart({ ...start, folder: "x\ny" })).toBeNull();
    expect(readAgentStart({ ...start, model: "$(rm -rf)" })).toBeNull();
    expect(readAgentStart({ ...start, relay: "file:///etc" })).toBeNull();
    expect(readAgentStart({ ...start, commit: "HEAD~1" })).toBeNull();
    expect(readAgentStart({ ...start, commit: "--exec=x" })).toBeNull();
    expect(spawnArgs(null)).toBeNull();
  });

  test("the JSON line kiwi spawn prints reads back; anything else is a failed start", () => {
    expect(readStarted('starting…\n{"handle":"warm-puma","dir":"/x","place":"kiwi:2"}\n')).toEqual({ handle: "warm-puma", dir: "/x", place: "kiwi:2" });
    expect(readStarted("kiwi: tmux isn't installed")).toBeNull();
    expect(readStarted('{"handle":"warm-puma","dir":"/x","place":null,"branch":"kiwi/fork-warm-puma"}')).toEqual({ handle: "warm-puma", dir: "/x", place: null, branch: "kiwi/fork-warm-puma" });
  });
});

describe("the app stops an agent with kiwi run --stop", () => {
  test("it names the agent by its project's code and handle, and asks for JSON", () => {
    expect(stopArgs({ code: " mc2-abc ", handle: "clever-fox" })).toEqual(["run", "--stop", "--code", "mc2-abc", "--as", "clever-fox", "--json"]);
  });

  test("a stop without a project or a handle, or with a handle that isn't one word, is refused", () => {
    expect(stopArgs({ handle: "clever-fox" })).toBeNull();
    expect(stopArgs({ code: "mc2-abc" })).toBeNull();
    expect(stopArgs({ code: "mc2-abc", handle: "clever fox" })).toBeNull();
    expect(stopArgs({ code: "mc2-abc", handle: "--all" })).toBeNull();
    expect(stopArgs([])).toBeNull();
  });

  test("its last JSON line says how it went; anything else is no answer", () => {
    expect(readStopped('noise\n{"handle":"clever-fox","alias":"app","stopped":"stopped"}\n')).toBe("stopped");
    expect(readStopped('{"stopped":"not-running"}')).toBe("not-running");
    expect(readStopped('{"stopped":"gone"}')).toBeNull();
    expect(readStopped("kiwi: no such channel")).toBeNull();
  });
});

describe("the app moves a stuck agent to another harness with kiwi run --switch (T686)", () => {
  test("it names the agent, the harness and the model, and asks for JSON", () => {
    expect(switchArgs({ code: " mc2-abc ", handle: "clever-fox", harness: "opencode", model: "claude-agent/opus" })).toEqual([
      "run",
      "--switch",
      "opencode",
      "--code",
      "mc2-abc",
      "--as",
      "clever-fox",
      "--model",
      "claude-agent/opus",
      "--json",
    ]);
  });

  test("a switch to a harness kiwi can't start, or without a project or handle, is refused", () => {
    expect(switchArgs({ code: "mc2-abc", handle: "clever-fox", harness: "notepad" })).toBeNull();
    expect(switchArgs({ code: "mc2-abc", handle: "clever-fox" })).toBeNull();
    expect(switchArgs({ handle: "clever-fox", harness: "claude" })).toBeNull();
    expect(switchArgs({ code: "mc2-abc", handle: "--all", harness: "claude" })).toBeNull();
    expect(switchArgs({ code: "mc2-abc", handle: "clever-fox", harness: "claude", model: "a b" })).toBeNull();
  });

  test("it reads the last JSON line kiwi run --switch prints", () => {
    expect(readSwitched('noise\n{"handle":"clever-fox","alias":"p","harness":"opencode","started":true}\n')).toEqual({ harness: "opencode", started: true });
    expect(readSwitched("kiwi: nope")).toBeNull();
  });
});
