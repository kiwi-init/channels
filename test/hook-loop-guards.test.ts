import { expect, test } from "bun:test";
import { mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchesItself } from "../desktop/src/cli.ts";
import { sessionUp, SLOT_GIVE_UP_MS } from "../src/hooks/listen.ts";
import { IN_HOOK_ENV, nestedHook } from "../src/hooks/run.ts";
import { PERMISSION_SECONDS } from "../src/hooks/install/claude.ts";

test("a kiwi hook started inside a kiwi hook ends at once", () => {
  const env: Record<string, string | undefined> = {};
  expect(nestedHook(env)).toBe(false);
  expect(env[IN_HOOK_ENV]).toBe("1");
  expect(nestedHook({ ...env })).toBe(true);
});

test("a listener with a named harness process lives while that process does", () => {
  expect(
    sessionUp(
      42,
      7,
      () => 1,
      (pid) => pid === 42,
    ),
  ).toBe(true);
  expect(
    sessionUp(
      42,
      7,
      () => 7,
      () => false,
    ),
  ).toBe(false);
});

test("a listener with no harness process ends once its parent is gone", () => {
  expect(sessionUp(undefined, 700, () => 700)).toBe(true);
  expect(sessionUp(undefined, 700, () => 1)).toBe(false);
  expect(sessionUp(undefined, 700, () => 812)).toBe(false);
});

test("a listener waits minutes, not forever, for a daemon", () => {
  expect(SLOT_GIVE_UP_MS).toBeLessThanOrEqual(5 * 60_000);
});

test("the permission hook gives up in minutes", () => {
  expect(PERMISSION_SECONDS).toBeLessThanOrEqual(300);
});

test("the app never writes a kiwi launcher that runs itself", () => {
  const dir = mkdtempSync(join(tmpdir(), "kiwi-launcher-self-"));
  const dest = join(dir, "kiwi");
  writeFileSync(dest, "#!/bin/sh\n");
  const link = join(dir, "kiwi.js");
  symlinkSync(dest, link);
  expect(launchesItself(dest, dest)).toBe(true);
  expect(launchesItself(link, dest)).toBe(true);
  expect(launchesItself(join(dir, "other.js"), dest)).toBe(false);
});
