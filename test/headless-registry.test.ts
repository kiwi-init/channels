import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnOwned } from "./owned.ts";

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

  test("on Windows a stop is asked in a file the runner reads, now or after its turn, and cleared", () => {
    expect(r.stopAsked("app", "ana")).toBeNull();
    r.askStop("app", "ana", "after-turn");
    expect(r.stopAsked("app", "ana")).toBe("after-turn");
    r.askStop("app", "ana", "now");
    expect(r.stopAsked("app", "ana")).toBe("now");
    r.clearStop("app", "ana");
    expect(r.stopAsked("app", "ana")).toBeNull();
  });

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
    expect(r.runArgs({ alias: "app", as: "ana", harness: "codex", model: "gpt-6" })).toEqual(["run", "--harness", "codex", "-c", "app", "--as", "ana", "--model", "gpt-6"]);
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

  test("agents saving their sessions at the same moment from separate processes all keep theirs", async () => {
    const seats = ["a1", "a2", "a3", "a4", "a5", "a6"];
    for (const as of seats) r.keepRunner({ alias: "busy", as, dir: "/w", harness: "claude" });
    const script = `const r = await import(${JSON.stringify(join(import.meta.dir, "../src/headless/registry.ts"))}); for (let i = 1; i <= 25; i++) r.noteSession("busy", process.argv.at(-1), "s-" + i);`;
    const runs = seats.map((as) => spawnOwned([process.execPath, "-e", script, as], { env: { ...process.env, KIWI_HOME: home }, stderr: "pipe" }));
    expect(await Promise.all(runs.map((p) => p.exited))).toEqual(seats.map(() => 0));
    expect(
      Object.fromEntries(
        r
          .readRunners()
          .filter((e) => e.alias === "busy")
          .map((e) => [e.as, e.session]),
      ),
    ).toEqual(Object.fromEntries(seats.map((as) => [as, "s-25"])));
  });
});
