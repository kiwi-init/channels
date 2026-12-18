import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { OLD_VERSIONS, seedOldVersions, versionFolders } from "../scripts/footprint.ts";

const made: string[] = [];
const scratch = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kiwi-footprint-versions-"));
  made.push(dir);
  return dir;
};

afterEach(() => {
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

test.skipIf(process.platform === "win32")("the upgrade run starts from three older kiwis, the newest on PATH and saying its version", () => {
  const kiwiHome = path.join(scratch(), ".kiwi");
  seedOldVersions(kiwiHome);
  expect(versionFolders(kiwiHome)).toEqual(OLD_VERSIONS);
  const said = spawnSync(path.join(kiwiHome, "bin", "kiwi"), ["--version"], { encoding: "utf8" });
  expect(said.stdout.trim()).toBe(`kiwi ${OLD_VERSIONS.at(-1)}`);
  expect(versionFolders(path.join(scratch(), ".kiwi"))).toEqual([]);
});
