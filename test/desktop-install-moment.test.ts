import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ending, freezeInstall, halfMade, probing, processes, quitFrozen, whyNot } from "../desktop/scripts/eb-install-moment.ts";
import { spawnOwned } from "./owned.ts";

const dir = mkdtempSync(join(tmpdir(), "kiwi-install-moment-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const bundle = join(dir, "kiwi.js");
writeFileSync(bundle, 'console.log("1.2.3");\n');

function app(name: string, ...args: string[]): { home: string; run: Bun.Subprocess } {
  const home = join(dir, name);
  mkdirSync(home);
  return {
    home,
    run: spawnOwned([process.execPath, join(import.meta.dir, "fixtures", "install-quit.ts"), ...args], { env: { ...process.env, KIWI_INSTALL: "", HOME: home }, stdout: "ignore", stderr: "ignore" }),
  };
}

const probesOf = (group: number) => processes().filter((p) => p.pgid === group && !ending(p) && probing(p));

test("the app is frozen while its launcher answers for the first time, however short that is, and a clean quit leaves nothing", async () => {
  const { home, run } = app("clean", bundle);
  const look = await freezeInstall(run.pid, home, 20_000, true);
  expect(look.kind).toBe("frozen");
  expect(halfMade(home)).toHaveLength(1);
  expect(probesOf(run.pid)).toHaveLength(1);
  if (look.kind === "frozen") quitFrozen(run.pid, look.probe);
  expect(await run.exited).toBe(0);
  expect(probesOf(run.pid)).toEqual([]);
  expect(halfMade(home)).toEqual([]);
});

test("an app that quits without ending its install is caught: the launcher outlives it and the half-made file stays", async () => {
  const { home, run } = app("careless", bundle, "carelessly");
  const look = await freezeInstall(run.pid, home, 20_000, true);
  if (look.kind === "frozen") quitFrozen(run.pid, look.probe);
  expect(await run.exited).toBe(0);
  const left = probesOf(run.pid);
  for (const p of left) process.kill(p.pid, "SIGKILL");
  expect(left).toHaveLength(1);
  expect(halfMade(home)).toHaveLength(1);
});

test("an install nobody saw and one that never came are told apart, each with the end of main.log", async () => {
  const done = join(dir, "done");
  mkdirSync(join(done, ".kiwi", "bin"), { recursive: true });
  writeFileSync(join(done, ".kiwi", "bin", "kiwi"), "");
  writeFileSync(join(done, "main.log"), "first\nlast\n");
  const missed = await freezeInstall(process.pid, done, 5_000, true);
  expect(missed.kind).toBe("missed");
  if (missed.kind !== "frozen") expect(whyNot(missed, done)).toMatch(/the CLI was in place after .*\nfirst\nlast$/s);

  const { home, run } = app("idle");
  const never = await freezeInstall(run.pid, home, 300, true);
  run.kill("SIGKILL");
  expect(never.kind).toBe("never");
  if (never.kind !== "frozen") expect(whyNot(never, home)).toContain("no CLI was in place after 0.3s");
});

test("a new CLI still being checked in its versions folder counts as half-made", () => {
  const home = join(dir, "checking");
  mkdirSync(join(home, ".kiwi", "versions", "1.2.3"), { recursive: true });
  writeFileSync(join(home, ".kiwi", "versions", "1.2.3", "new-42-abc-kiwi"), "");
  writeFileSync(join(home, "news.txt"), "");
  expect(halfMade(home)).toEqual([".kiwi/versions/1.2.3/new-42-abc-kiwi (0 MB)"]);
});
