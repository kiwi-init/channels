import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ghosttyVtFile, OWN_GHOSTTY_VT_DIR, OWN_TMUX_DIR, TMUX_VERSION } from "@kiwi/core/own-tools.ts";
import { keepGhosttyVt, keepTmux } from "../desktop/src/own-tools.ts";
import { findGhosttyVt, findTmux, ownTmuxes } from "../src/own-tools.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function folder(): string {
  const d = mkdtempSync(join(tmpdir(), "kiwi-own-tools-"));
  dirs.push(d);
  return d;
}

function fakeTmux(dir: string, says: string, name = "tmux"): string {
  const bin = join(dir, name);
  writeFileSync(bin, `#!/bin/sh\necho "${says}"\n`, { mode: 0o755 });
  return bin;
}

const unix = process.platform !== "win32";

test.if(unix)("the app's tmux lands in the Kiwi home under its version, where the daemon looks first, and a working copy is kept", async () => {
  const [app, home] = [folder(), folder()];
  const bundled = fakeTmux(app, "tmux 3.8");
  const dest = join(home, OWN_TMUX_DIR, "tmux-3.8");
  expect(await keepTmux(bundled, home)).toBe(dest);
  expect(statSync(dest).mode & 0o777).toBe(0o755);
  expect(statSync(join(home, OWN_TMUX_DIR)).mode & 0o777).toBe(0o700);
  expect(findTmux(home, { PATH: app })).toEqual({ path: dest, from: "app" });
  const placed = statSync(dest).mtimeMs;
  await Bun.sleep(20);
  expect(await keepTmux(bundled, home)).toBe(dest);
  expect(statSync(dest).mtimeMs).toBe(placed);
  expect(readdirSync(join(home, OWN_TMUX_DIR))).toEqual(["tmux-3.8"]);
});

test.if(unix)("a newer app adds its version next to the old one, which a running server may still need, and the newest comes first", async () => {
  const home = folder();
  await keepTmux(fakeTmux(folder(), "tmux 3.8"), home);
  await keepTmux(fakeTmux(folder(), "tmux 3.10a"), home);
  await keepTmux(fakeTmux(folder(), "tmux 3.9"), home);
  expect(ownTmuxes(home).map((bin) => bin.slice(bin.lastIndexOf("/") + 1))).toEqual(["tmux-3.10a", "tmux-3.9", "tmux-3.8"]);
});

test.if(unix)("a broken copy is replaced, and something that isn't tmux is never placed", async () => {
  const home = folder();
  const bundled = fakeTmux(folder(), "tmux 3.8");
  const dest = (await keepTmux(bundled, home))!;
  writeFileSync(dest, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  expect(await keepTmux(bundled, home)).toBe(dest);
  expect(readFileSync(dest, "utf8")).toContain("tmux 3.8");
  const other = folder();
  expect(await keepTmux(fakeTmux(folder(), "not tmux"), other)).toBeNull();
  expect(readdirSync(other)).toEqual([]);
});

test.if(unix)("with no tmux from the app, the daemon takes KIWI_TMUX, else the tmux on PATH, else none", () => {
  const [home, bin, named] = [folder(), folder(), folder()];
  const onPath = fakeTmux(bin, "tmux 3.5");
  const mine = fakeTmux(named, "tmux 3.6", "my-tmux");
  expect(findTmux(home, { PATH: bin })).toEqual({ path: onPath, from: "path" });
  expect(findTmux(home, { PATH: bin, KIWI_TMUX: mine })).toEqual({ path: mine, from: "env" });
  expect(findTmux(home, { PATH: `${named}:${bin}`, KIWI_TMUX: "my-tmux" })).toEqual({ path: mine, from: "env" });
  expect(findTmux(home, { PATH: bin, KIWI_TMUX: join(named, "missing") })).toBeNull();
  expect(findTmux(home, { PATH: folder() })).toBeNull();
  mkdirSync(join(home, OWN_TMUX_DIR));
  writeFileSync(join(home, OWN_TMUX_DIR, "tmux-3.8"), "not runnable", { mode: 0o644 });
  expect(findTmux(home, { PATH: bin })).toEqual({ path: onPath, from: "path" });
});

test.if(unix)("the app's libghostty-vt lands in the Kiwi home, is kept while it's the same and replaced when the app ships another", async () => {
  const [app, home] = [folder(), folder()];
  const bundled = join(app, ghosttyVtFile());
  writeFileSync(bundled, "library one");
  const dest = join(home, OWN_GHOSTTY_VT_DIR, ghosttyVtFile());
  expect(await keepGhosttyVt(bundled, home)).toBe(dest);
  expect(statSync(join(home, OWN_GHOSTTY_VT_DIR)).mode & 0o777).toBe(0o700);
  const placed = statSync(dest);
  await Bun.sleep(20);
  expect(await keepGhosttyVt(bundled, home)).toBe(dest);
  expect(statSync(dest).mtimeMs).toBe(placed.mtimeMs);
  writeFileSync(bundled, "library two");
  expect(await keepGhosttyVt(bundled, home)).toBe(dest);
  expect(readFileSync(dest, "utf8")).toBe("library two");
  expect(statSync(dest).ino).not.toBe(placed.ino);
  expect(readdirSync(join(home, OWN_GHOSTTY_VT_DIR))).toEqual([ghosttyVtFile()]);
  expect(await keepGhosttyVt(join(app, "missing"), folder())).toBeNull();
});

test.if(unix)("the daemon loads the app's libghostty-vt, else KIWI_GHOSTTY_VT, else none", async () => {
  const [home, dev] = [folder(), folder()];
  const mine = join(dev, "libghostty-vt.custom");
  writeFileSync(mine, "dev build");
  expect(findGhosttyVt(home, {})).toBeNull();
  expect(findGhosttyVt(home, { KIWI_GHOSTTY_VT: join(dev, "missing") })).toBeNull();
  expect(findGhosttyVt(home, { KIWI_GHOSTTY_VT: mine })).toEqual({ path: mine, from: "env" });
  const bundled = join(folder(), ghosttyVtFile());
  writeFileSync(bundled, "app build");
  const dest = (await keepGhosttyVt(bundled, home))!;
  expect(findGhosttyVt(home, { KIWI_GHOSTTY_VT: mine })).toEqual({ path: dest, from: "app" });
});

test("build-tmux.sh builds the tmux version the app checks for", () => {
  const script = readFileSync(join(import.meta.dir, "..", "scripts", "build-tmux.sh"), "utf8");
  expect(/^TMUX_VERSION=(.+)$/m.exec(script)?.[1]).toBe(TMUX_VERSION);
});

test("libghostty-vt has one file name per platform, the one the app ships and the daemon loads", () => {
  expect(ghosttyVtFile("darwin")).toBe("libghostty-vt.dylib");
  expect(ghosttyVtFile("linux")).toBe("libghostty-vt.so");
});
