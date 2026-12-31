import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnOwnedSync } from "./owned.ts";

const ACTION = resolve(import.meta.dir, "../.github/actions/browser");
const AZURE = "http://azure.archive.ubuntu.com/ubuntu/\tpriority:1";
const UBUNTU = "https://archive.ubuntu.com/ubuntu/\tpriority:2";
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function install(bunx: string, { limit = 5, mirrors = `${AZURE}\n${UBUNTU}\n` }: { limit?: number; mirrors?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "browser-tries-"));
  dirs.push(dir);
  const tool = (name: string, body: string): void => {
    writeFileSync(join(dir, name), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(join(dir, name), 0o755);
  };
  tool("bunx", `echo "bunx $TRY $*" >> "$DIR/calls"\n${bunx}`);
  tool("dpkg", `echo "dpkg $*" >> "$DIR/calls"`);
  writeFileSync(join(dir, "mirrors"), mirrors);
  const done = spawnOwnedSync(["bash", join(ACTION, "tries.sh"), String(limit), "The packages", "bash", join(ACTION, "packages.sh"), "webkit"], {
    env: { ...process.env, PATH: `${dir}:${process.env["PATH"]}`, DIR: dir, APT_MIRRORS: join(dir, "mirrors") },
  });
  return {
    dir,
    code: done.exitCode,
    out: done.stdout.toString(),
    calls: readFileSync(join(dir, "calls"), "utf8").trim().split("\n"),
    mirrors: readFileSync(join(dir, "mirrors"), "utf8"),
  };
}

test("an install that works is done once, from the mirrors as they are", () => {
  const { code, out, calls, mirrors } = install("exit 0");
  expect(code).toBe(0);
  expect(calls).toEqual(["bunx 1 playwright-core install-deps webkit"]);
  expect(mirrors).toContain(AZURE);
  expect(out).not.toContain("::");
});

test("a slow install is stopped with everything it started, and tried again without Azure's mirror", () => {
  const { dir, code, out, calls, mirrors } = install(`[ "$TRY" -gt 1 ] && exit 0\n(sleep 3; touch "$DIR/still-running") &\nwait`, { limit: 1 });
  expect(code).toBe(0);
  expect(calls).toEqual(["bunx 1 playwright-core install-deps webkit", "dpkg --configure -a", "bunx 2 playwright-core install-deps webkit"]);
  expect(mirrors).toBe(`${UBUNTU}\n`);
  expect(out).toMatch(/::warning::The packages: try 1 of 3 was stopped after [1-5] s/);
  Bun.sleepSync(2500);
  expect(existsSync(join(dir, "still-running"))).toBe(false);
});

test("after the third try it is red and says why", () => {
  const { code, out, calls } = install("exit 7");
  expect(code).toBe(7);
  expect(calls.filter((call) => call.startsWith("bunx"))).toHaveLength(3);
  expect(out.match(/::warning::The packages: try \d of 3 failed with exit code 7/g)).toHaveLength(3);
  expect(out).toContain("::error::The packages: not installed");
});

test("Azure's mirror stays when there is no other", () => {
  expect(install("exit 7", { mirrors: `${AZURE}\n` }).mirrors).toBe(`${AZURE}\n`);
});
