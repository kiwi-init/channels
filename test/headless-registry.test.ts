import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "kiwi-runners-"));
const prior = process.env.KIWI_HOME;
beforeAll(() => {
  process.env.KIWI_HOME = home;
});
afterAll(() => {
  if (prior === undefined) delete process.env.KIWI_HOME;
  else process.env.KIWI_HOME = prior;
  rmSync(home, { recursive: true, force: true });
});

describe("the computer keeps a list of its headless agents, and brings them back", async () => {
  const r = await import("../src/headless/registry.ts");

  test("an agent is kept once, keeps its session across a restart of the same harness, and is forgotten", () => {
    r.keepRunner({ alias: "app", as: "ana", dir: "/w", harness: "claude" });
    r.noteSession("app", "ana", "s-1");
    r.keepRunner({ alias: "app", as: "ana", dir: "/w", harness: "claude", model: "opus" });
    expect(r.readRunners()).toMatchObject([{ alias: "app", as: "ana", dir: "/w", harness: "claude", model: "opus", session: "s-1" }]);
    expect(r.sessionOf("app", "ana")).toBe("s-1");
    r.keepRunner({ alias: "app", as: "ana", dir: "/w", harness: "codex" });
    expect(r.sessionOf("app", "ana")).toBeUndefined();
    r.forgetRunner("app", "ana");
    expect(r.readRunners()).toEqual([]);
  });

  test("kiwi run gets the seat and its preference back", () => {
    expect(r.runArgs({ alias: "app", as: "ana", harness: "gemini", model: "gemini-3-pro" })).toEqual(["run", "--harness", "gemini", "-c", "app", "--as", "ana", "--model", "gemini-3-pro"]);
  });

  test("one process at a time starts an agent, and tries again after a minute", () => {
    const e = { alias: "app", as: "bo" };
    expect(r.claimStart(e)).toBe(true);
    expect(r.claimStart(e)).toBe(false);
    const path = join(home, "agents", "starting", "app--bo");
    const old = (Date.now() - 120_000) / 1000;
    utimesSync(path, old, old);
    expect(r.claimStart(e)).toBe(true);
  });

  test("an agent whose project is gone from this computer is forgotten, not started", () => {
    mkdirSync(join(home, "w"), { recursive: true });
    r.keepRunner({ alias: "nowhere", as: "cy", dir: join(home, "w"), harness: "claude" });
    const started: string[] = [];
    const out = r.revive(Date.now(), (e) => (started.push(e.as), 1));
    expect(out).toEqual({ started: [], forgot: ["nowhere/cy"] });
    expect(started).toEqual([]);
    expect(r.readRunners()).toEqual([]);
  });
});
