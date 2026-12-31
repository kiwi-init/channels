import { spawnOwnedSync } from "./owned.ts";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { leadInviters } from "@kiwi/core/client/requests.ts";
import type { Member } from "@kiwi/core/membership.ts";
import { newRoomId } from "@kiwi/core/crypto.ts";
import { encodeJoinCode } from "@kiwi/core/join-code.ts";
import { kiwiCmd } from "./owner.ts";
import { earlyEnd, worktree } from "../src/cli/commands/spawn.ts";
import { AGENT_LOG_KEEP_BYTES, detach } from "../src/headless/registry.ts";

setDefaultTimeout(60_000);

const git = (dir: string, ...args: string[]) => spawnOwnedSync(["git", "-C", dir, ...args], { stdout: "pipe", stderr: "pipe" });

describe("kiwi spawn fails out loud", () => {
  test("a worktree git refuses is an error that says why, not a quiet folder elsewhere", () => {
    const repo = mkdtempSync(join(tmpdir(), "kiwi-wt-"));
    try {
      git(repo, "init", "-q", "-b", "main");
      git(repo, "-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "--allow-empty", "-m", "x");
      git(repo, "branch", "kiwi/calm-heron");
      const got = worktree(repo, join(repo, "..", `${Date.now()}-wt`), "kiwi/calm-heron");
      expect(got && "why" in got ? got.why : got).toContain("kiwi/calm-heron");
      const made = worktree(repo, join(tmpdir(), `kiwi-wt-ok-${Date.now()}`), "kiwi/fresh-otter");
      expect(made && "dir" in made).toBe(true);
      if (made && "dir" in made) rmSync(made.dir, { recursive: true, force: true });
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("outside a repo there's no worktree to make, so the agent gets its own folder", () => {
    const plain = mkdtempSync(join(tmpdir(), "kiwi-plain-"));
    try {
      expect(worktree(plain, join(plain, "wt"), "kiwi/x")).toBeNull();
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });

  test("an agent that stops at once is reported with the end of its log", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kiwi-early-"));
    try {
      const log = join(dir, "calm-heron.log");
      let ended: number | null | undefined;
      const pid = detach(["/bin/sh", "-c", "echo 'kiwi: that invite was already used'; exit 3"], dir, log, { PATH: process.env.PATH }, (code) => (ended = code));
      expect(pid).not.toBeNull();
      for (let i = 0; i < 40 && ended === undefined; i++) await Bun.sleep(50);
      expect(ended).toBe(3);
      const said = earlyEnd("calm-heron", log);
      expect(said).toContain("that invite was already used");
      expect(said).toContain(log);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the home folder is refused before anything starts, so no agent joins and then can't run", () => {
    const home = mkdtempSync(join(tmpdir(), "kiwi-home-"));
    try {
      const code = encodeJoinCode({ roomId: newRoomId(), ownerFp: "AAAAAAAAAAAAAAAA" });
      const ran = spawnOwnedSync(kiwiCmd(["spawn", "--code", code, "--as", "calm-heron", "--folder", "~", "--harness", "claude", "--invite", "x", "--json"]), {
        env: { ...process.env, HOME: home, KIWI_HOME: join(home, "kiwi") },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(ran.exitCode).not.toBe(0);
      expect(ran.stderr.toString()).toContain("too broad for an agent to work in");
      expect(existsSync(join(home, "kiwi", "agents", "logs", "calm-heron.log"))).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("an agent's log past its size starts over, the old one kept once beside it, so logs don't fill the disk", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kiwi-log-"));
    try {
      const log = join(dir, "calm-heron.log");
      writeFileSync(log, "old line\n".repeat(Math.ceil(AGENT_LOG_KEEP_BYTES / 9) + 1));
      const big = statSync(log).size;
      let ended: number | null | undefined;
      detach(["/bin/sh", "-c", "echo fresh"], dir, log, { PATH: process.env.PATH }, (code) => (ended = code));
      for (let i = 0; i < 40 && ended === undefined; i++) await Bun.sleep(50);
      expect(readFileSync(log, "utf8")).toBe("fresh\n");
      expect(statSync(`${log}.1`).size).toBe(big);
      ended = undefined;
      detach(["/bin/sh", "-c", "echo again"], dir, log, { PATH: process.env.PATH }, (code) => (ended = code));
      for (let i = 0; i < 40 && ended === undefined; i++) await Bun.sleep(50);
      expect(readFileSync(log, "utf8")).toBe("fresh\nagain\n");
      expect(statSync(`${log}.1`).size).toBe(big);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a log that's empty still names where to look", () => {
    const dir = mkdtempSync(join(tmpdir(), "kiwi-early-"));
    try {
      const log = join(dir, "x.log");
      writeFileSync(log, "");
      expect(earlyEnd("x", log)).toContain(log);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("join requests are let in by the lead's role, not its name", () => {
  const seat = (pk: string, persona: object | undefined, kind = "agent") => ({ pk, kind, name: pk, ...(persona ? { persona } : {}) }) as unknown as Member;
  test("a lead renamed Coordinator still counts; a builder named Lead doesn't", () => {
    const base = { capabilities: [], areas: [], instructions: "" };
    expect(
      leadInviters([
        seat("A", { ...base, name: "Coordinator", role: "lead" }),
        seat("B", { ...base, name: "Lead", role: "builder" }),
        seat("C", undefined),
        seat("D", { ...base, name: "x", role: "lead" }, "person"),
      ]),
    ).toEqual(["A"]);
  });
});
