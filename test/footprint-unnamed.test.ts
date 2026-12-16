import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { unnamedLeftovers } from "../scripts/footprint.ts";

const made: string[] = [];
const scratch = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kiwi-footprint-unnamed-"));
  made.push(dir);
  return dir;
};

afterEach(() => {
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const touch = (home: string, rel: string): void => {
  fs.mkdirSync(path.dirname(path.join(home, rel)), { recursive: true });
  fs.writeFileSync(path.join(home, rel), "x");
};

test("names only what the app left in the home folder under a name a user can't trace back to it", () => {
  const home = scratch();
  for (const rel of [
    ".kiwi/config.json",
    ".local/share/com.kiwiinit.channels/main.log",
    "Library/Caches/com.kiwiinit.channels/data",
    "AppData/Local/Programs/Channels/Channels.exe",
    ".config/fish/conf.d/kiwi.fish",
    ".bashrc",
    ".cache/mesa_shader_cache/index",
    "code/project/README.md",
    ".cache/electron-stray/blob",
    ".config/Electron/Preferences",
    "Library/Application Support/Electron/Local State",
    ".pki/nssdb/cert9.db",
    ".cache/fontconfig/x.cache-9",
    ".local/share/pki/nssdb/cert9.db",
    "Desktop/Channels.lnk",
    "Desktop/desktop.ini",
    "Documents/report.txt",
  ])
    touch(home, rel);
  expect(unnamedLeftovers(home, [path.join(home, "code")])).toEqual([".cache/electron-stray", ".config/Electron", ".pki", "Documents/report.txt", "Library/Application Support/Electron"]);
  expect(unnamedLeftovers(path.join(home, "nowhere"))).toEqual([]);
});
