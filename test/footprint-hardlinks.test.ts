import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { diskBytes, kiwiBinaries, stateBytes } from "../scripts/footprint.ts";

const made: string[] = [];
const scratch = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kiwi-footprint-links-"));
  made.push(dir);
  return dir;
};

afterEach(() => {
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

test("a kiwi hard-linked into bin and its versions folder is one copy on disk, a real copy is two", () => {
  const home = scratch();
  const version = path.join(home, ".kiwi/versions/2026.12.7/kiwi");
  const bin = path.join(home, ".kiwi/bin/kiwi");
  fs.mkdirSync(path.dirname(version), { recursive: true });
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(version, Buffer.alloc(2 * 1024 * 1024, 1), { mode: 0o755 });
  fs.linkSync(version, bin);
  const one = diskBytes(home);
  expect(kiwiBinaries(home)).toHaveLength(1);
  expect(one).toBeLessThan(3 * 1024 * 1024);
  expect(stateBytes(path.join(home, ".kiwi"))).toBeLessThan(64 * 1024);

  fs.rmSync(bin);
  fs.copyFileSync(version, bin);
  expect(kiwiBinaries(home)).toHaveLength(2);
  expect(diskBytes(home)).toBeGreaterThan(one + 1024 * 1024);
});
