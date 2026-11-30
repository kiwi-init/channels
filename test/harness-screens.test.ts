import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { WakeHarness } from "@kiwi/core/wake.ts";
import { typedInput } from "../src/daemon/screen-state.ts";
import { promptState, screenActivity } from "../src/daemon/wake-pane.ts";
import { findVtLibrary } from "../src/own-tools.ts";
import { openVt, type Look } from "../src/vt/vt.ts";

const dir = join(import.meta.dir, "fixtures", "harness-screens");
const text = (name: string): string => readFileSync(join(dir, `${name}.txt`), "utf8");

function replay(name: string): { screen: string; look: Look } {
  const vt = openVt(120, 40);
  try {
    vt.write(readFileSync(join(dir, `${name}.vt`), "utf8").replace(/\n/g, "\r\n"));
    return { screen: vt.screen(), look: vt.look() };
  } finally {
    vt.close();
  }
}

const SCREENS: readonly [name: string, harness: WakeHarness, fromText: string, fromCells: string][] = [
  ["claude-trust", "claude", "asking", "asking"],
  ["claude-idle", "claude", "ready", "ready"],
  ["claude-idle-after", "claude", "ready", "ready"],
  ["claude-draft", "claude", "ready", "draft"],
  ["claude-busy", "claude", "busy", "busy"],
  ["claude-asking", "claude", "asking", "asking"],
  ["claude-permission", "claude", "asking", "asking"],
  ["claude-theme", "claude", "asking", "asking"],
  ["claude-login", "claude", "asking", "asking"],
  ["claude-security", "claude", "asking", "asking"],
  ["opencode-idle", "opencode", "ready", "ready"],
  ["opencode-idle-after", "opencode", "ready", "ready"],
  ["opencode-draft", "opencode", "ready", "draft"],
  ["opencode-busy", "opencode", "busy", "busy"],
];

describe("Claude Code 2.1.332 and OpenCode 2.3.2, as they draw their screens", () => {
  test("read as text (a pane in a person's own tmux): busy and asking, but a draft looks like its placeholder", () => {
    for (const [name, harness, fromText] of SCREENS) expect([name, promptState(text(name), text(name), harness)]).toEqual([name, fromText]);
  });

  describe.skipIf(!findVtLibrary())("read as cells (Channels' own tmux, through libghostty)", () => {
    test("a half-typed prompt is a draft, told from the placeholder by its style: Claude Code's is faint, OpenCode's low contrast", () => {
      for (const [name, harness, , fromCells] of SCREENS) {
        const { screen, look } = replay(name);
        expect([name, promptState(screen, screen, harness, look)]).toEqual([name, fromCells]);
      }
    });

    test("the agent card shows working, waiting or idle from the same reading", () => {
      const shown = (name: string, harness: WakeHarness) => {
        const { screen, look } = replay(name);
        return screenActivity(screen, harness, look);
      };
      expect([shown("claude-busy", "claude"), shown("claude-permission", "claude"), shown("claude-idle", "claude"), shown("opencode-busy", "opencode"), shown("opencode-draft", "opencode")]).toEqual([
        "working",
        "waiting",
        "idle",
        "working",
        "idle",
      ]);
    });

    test("a screen that isn't the harness's input box is read as nothing, never as a draft", () => {
      expect(typedInput(replay("claude-idle").look, "opencode")).toBeNull();
      expect(typedInput(replay("opencode-idle").look, "claude")).toBeNull();
      expect(typedInput(replay("claude-draft").look, "agy")).toBeNull();
      expect(typedInput(replay("claude-idle").look, "claude")).toBe(false);
      expect(typedInput(replay("opencode-busy").look, "opencode")).toBe(false);
    });
  });
});
