import { expect, test } from "bun:test";
import { lstatSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeWhole } from "../src/hooks/files.ts";

const dirOf = () => mkdtempSync(join(tmpdir(), "kiwi-write-whole-"));

test("a harness's settings file is swapped in whole, keeping its mode and leaving no temp file behind", () => {
  const dir = dirOf();
  try {
    const p = join(dir, "settings.json");
    writeFileSync(p, "{}\n", { mode: 0o640 });
    writeWhole(p, '{ "hooks": {} }\n');
    expect(readFileSync(p, "utf8")).toBe('{ "hooks": {} }\n');
    expect(statSync(p).mode & 0o777).toBe(0o640);
    expect(readdirSync(dir)).toEqual(["settings.json"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a settings file kept as a symlink into a dotfiles folder stays a symlink, and its target gets the new text", () => {
  const dir = dirOf();
  try {
    const target = join(dir, "dotfiles", "settings.json");
    writeWhole(target, "{}\n");
    const link = join(dir, "claude", "settings.json");
    writeWhole(join(dir, "claude", "keep"), "");
    symlinkSync(target, link);
    writeWhole(link, '{ "a": 1 }\n');
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readlinkSync(link)).toBe(target);
    expect(readFileSync(target, "utf8")).toBe('{ "a": 1 }\n');
    expect(readdirSync(join(dir, "dotfiles"))).toEqual(["settings.json"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a file that isn't there yet is made, with its folder", () => {
  const dir = dirOf();
  try {
    const p = join(dir, "new", "config.toml");
    writeWhole(p, "x = 1\n");
    expect(readFileSync(p, "utf8")).toBe("x = 1\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
