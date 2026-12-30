import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { spawnOwnedSync } from "./owned.ts";

setDefaultTimeout(60_000);

const CLI = resolve(import.meta.dir, "../desktop/src/cli.ts");
const made: string[] = [];

afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

function inHome(prepare: (home: string) => void): { home: string; out: { file: string | null; notes: string[] } } {
  const home = mkdtempSync(join(tmpdir(), "kiwi-shell-profile-"));
  made.push(home);
  mkdirSync(join(home, ".kiwi", "bin"), { recursive: true });
  prepare(home);
  const script = `const { ensureOnPath } = await import(${JSON.stringify(CLI)}); const notes = []; const file = ensureOnPath((l) => notes.push(l)); console.log(JSON.stringify({ file, notes }));`;
  const r = spawnOwnedSync([process.execPath, "-e", script], { cwd: resolve(import.meta.dir, ".."), env: { ...process.env, HOME: home, SHELL: "/bin/bash", KIWI_INSTALL: "" } });
  expect(r.exitCode).toBe(0);
  return { home, out: JSON.parse(r.stdout.toString().trim().split("\n").at(-1)!) };
}

test.skipIf(process.platform !== "linux")("a shell profile the app can't open is left to the person, with a note, instead of failing the app's CLI setup", () => {
  const { home, out } = inHome((h) => mkdirSync(join(h, ".bashrc")));
  expect(out.file).toBeNull();
  expect(out.notes).toHaveLength(1);
  expect(out.notes[0]).toContain(join(home, ".kiwi", "bin"));
  expect(out.notes[0]).toContain("add it there yourself");
});

test.skipIf(process.platform !== "linux")("a writable profile still gets the line, and no note", () => {
  const { home, out } = inHome((h) => writeFileSync(join(h, ".bashrc"), "alias ll='ls -l'\n"));
  expect(out.file).toBe(join(home, ".bashrc"));
  expect(out.notes).toEqual([]);
  expect(readFileSync(join(home, ".bashrc"), "utf8")).toContain('export PATH="$HOME/.kiwi/bin:$PATH"');
});
