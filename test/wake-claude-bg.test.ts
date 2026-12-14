import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { asleepIn, readBgSessions } from "../src/daemon/claude-bg.ts";
import { holdSeat } from "../src/hold.ts";
import { wakePath, wakePrompt, wakeWords } from "@kiwi/core/wake.ts";
import { spawnOwned } from "./owned.ts";
import { wakeHarness } from "./wake-harness.ts";

setDefaultTimeout(60_000);

const w = wakeHarness();
const { calls, bindAs, until, seat, quiet, bin } = w;

const agentsFile = join(bin, "agents.json");
const work = realpathSync(mkdtempSync(join(tmpdir(), "kiwi-wake-bg-")));

const fakeClaude = (): void => {
  const path = join(bin, "claude");
  writeFileSync(
    path,
    `#!/bin/sh\nif [ "$1" = agents ]; then cat "${agentsFile}"; exit 0; fi\necho claude >> "$FAKE_WAKE_LOG"\nfor a in "$@"; do echo "$a" >> "$FAKE_WAKE_LOG"; done\necho "cwd $(pwd -P)" >> "$FAKE_WAKE_LOG"\necho "---" >> "$FAKE_WAKE_LOG"\n`,
  );
  chmodSync(path, 0o755);
};

const listed = (entries: object[]): void => writeFileSync(agentsFile, JSON.stringify(entries));

const goneSession = async (): Promise<{ pid: number; started: string }> => {
  const child = spawnOwned(["true"]);
  await child.exited;
  return { pid: child.pid, started: "gone" };
};

const asleep = { id: "5e55a0aa", kind: "background", sessionId: "5e55a0aa-0000-4000-8000-000000000001", cwd: work, name: "b1", state: "done" };

describe("a Claude Code agent in a background session that fell asleep", () => {
  test("Claude Code's list is read strictly: background sessions only, live when it has a process", () => {
    const text = JSON.stringify([
      { ...asleep },
      { ...asleep, id: "a11fe000", sessionId: "live-1", pid: 42, status: "idle" },
      { kind: "interactive", sessionId: "tty-1", cwd: "/work", pid: 7 },
      { kind: "background", sessionId: 3, cwd: "/work" },
      "noise",
    ]);
    expect(readBgSessions(text)).toEqual([
      { session: asleep.sessionId, cwd: work, live: false },
      { session: "live-1", cwd: work, live: true },
    ]);
    expect(readBgSessions("not json")).toEqual([]);
    expect(readBgSessions("{}")).toEqual([]);
  });

  test("a session with any live copy isn't asleep", () => {
    const list = readBgSessions(JSON.stringify([asleep, { ...asleep, pid: 9 }]));
    expect(asleepIn(list, asleep.sessionId)).toBeNull();
    expect(asleepIn(readBgSessions(JSON.stringify([asleep])), asleep.sessionId)).toMatchObject({ cwd: work });
    expect(asleepIn([], asleep.sessionId)).toBeNull();
  });

  test("an asleep session is resumed, a held one never is, and a running one keeps its hooks", () => {
    const session = asleep.sessionId;
    expect(wakePath({ harness: "claude", session, asleep: true }, true)).toEqual({ kind: "command", via: "claude-resume", session });
    expect(wakePath({ harness: "claude", session, asleep: true }, false)).toEqual({ kind: "command", via: "claude-resume", session });
    expect(wakePath({ harness: "claude", session, asleep: true, held: true }, true)).toMatchObject({ kind: "none" });
    expect(wakePath({ harness: "claude", session, asleep: false }, true)).toEqual({ kind: "hooks" });
    expect(wakeWords("claude-resume")).toBe("resuming its sleeping background session");
  });

  test("a message resumes the sleeping session once, in its own folder, with the wake prompt", async () => {
    fakeClaude();
    listed([asleep]);
    bindAs({ harness: "claude", session: asleep.sessionId, ...(await goneSession()) });
    const before = await quiet();
    await w.ownerCh.send("for the sleeping agent", { to: ["claude"] });
    await until("a resume", () => calls().length === before + 1);
    expect(calls().at(-1)).toEqual(["claude", "--resume", asleep.sessionId, "--bg", wakePrompt("test", "claude"), `cwd ${work}`]);
    await until("the wake's record", async () => (await seat())?.wake.last?.via === "claude-resume");
    expect((await seat())?.wake.last).toMatchObject({ via: "claude-resume", ok: true });
    listed([{ ...asleep, pid: 4242, status: "idle" }]);
    await w.ownerCh.send("while the resumed session reads", { to: ["claude"] });
    await Bun.sleep(900);
    expect(calls().length).toBe(before + 1);
  });

  test("a session that's running again is left to its hooks, with no second copy", async () => {
    listed([{ ...asleep, pid: 4242, status: "idle" }]);
    bindAs({ harness: "claude", session: asleep.sessionId, ...(await goneSession()) });
    const before = await quiet();
    await w.ownerCh.send("for the running agent", { to: ["claude"] });
    await Bun.sleep(1_500);
    expect(calls().length).toBe(before);
  });

  test("a session that left this computer isn't resumed here", async () => {
    listed([]);
    bindAs({ harness: "claude", session: asleep.sessionId, ...(await goneSession()) });
    const before = await quiet();
    await w.ownerCh.send("for the agent on the other computer", { to: ["claude"] });
    await Bun.sleep(1_500);
    expect(calls().length).toBe(before);
  });

  test("a held seat isn't resumed, even with its session asleep here", async () => {
    listed([asleep]);
    bindAs({ harness: "claude", session: asleep.sessionId, ...(await goneSession()) });
    const before = await quiet();
    expect(holdSeat("test", "claude", "crossing")).toMatchObject({ kind: "changed" });
    await w.ownerCh.send("while the seat crosses", { to: ["claude"] });
    await Bun.sleep(1_500);
    expect(calls().length).toBe(before);
    rmSync(work, { recursive: true, force: true });
  });
});
