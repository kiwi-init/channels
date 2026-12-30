import { spawnOwned, spawnOwnedSync } from "./owned.ts";
import { expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { appImageHome, cantSwap, macAppHome, githubHop, latestTag, ownAppImage, relaunchAfter, releaseDownload, startsAgain, swapAsset, swapScript } from "../desktop/src/update-asset.ts";

setDefaultTimeout(60_000);

test("a Mac swaps itself for the zip for its CPU", () => {
  expect(swapAsset("0.14.0", "darwin", "arm64")).toBe("Channels-0.14.0-mac-arm64.zip");
  expect(swapAsset("0.14.0", "darwin", "x64")).toBe("Channels-0.14.0-mac-x64.zip");
});

test("an AppImage swaps itself for the AppImage for its CPU (T1554)", () => {
  expect(swapAsset("0.27.0", "linux", "x64", "/home/a/Applications/Channels.AppImage")).toBe("Channels-0.27.0-linux-x86_64.AppImage");
  expect(swapAsset("0.27.0", "linux", "arm64", "/home/a/Applications/Channels.AppImage")).toBe("Channels-0.27.0-linux-aarch64.AppImage");
  expect(swapAsset("0.27.0", "linux", "ia32", "/home/a/Applications/Channels.AppImage")).toBeNull();
});

test("a Linux app that isn't an AppImage and Windows never swap themselves (T1554)", () => {
  expect(swapAsset("0.27.0", "linux", "x64")).toBeNull();
  expect(swapAsset("0.27.0", "linux", "arm64")).toBeNull();
  expect(swapAsset("0.27.0", "win32", "x64")).toBeNull();
});

test("it's an AppImage only when its own executable runs from the AppImage's mount: an inherited APPIMAGE names someone else's app (T1554)", () => {
  const image = "/home/a/Applications/Channels.AppImage";
  expect(ownAppImage(image, "/tmp/.mount_ChanXYZ", "/tmp/.mount_ChanXYZ/Channels/bin/bun")).toBe(image);
  expect(ownAppImage("/home/a/Cursor.AppImage", "/tmp/.mount_CursorXYZ", "/opt/Channels/bin/bun")).toBeUndefined();
  expect(ownAppImage(image, "/tmp/.mount_Chan", "/tmp/.mount_ChanXYZ/Channels/bin/bun")).toBeUndefined();
  expect(ownAppImage(image, undefined, "/tmp/.mount_ChanXYZ/Channels/bin/bun")).toBeUndefined();
  expect(ownAppImage("Channels.AppImage", "/tmp/.mount_ChanXYZ", "/tmp/.mount_ChanXYZ/Channels/bin/bun")).toBeUndefined();
  expect(ownAppImage(image, "/tmp/.mount_ChanXYZ/../..", "/opt/Channels/bin/bun")).toBeUndefined();
});

test("the latest tag comes only from this repo's releases/latest redirect on github.com over https, the files from its download path, and redirects stay on GitHub's hosts (T1554, T985)", () => {
  const repo = "kiwi-init/channels";
  expect(latestTag(repo, "https://github.com/kiwi-init/channels/releases/tag/v0.27.5")).toBe("v0.27.5");
  for (const bad of [
    null,
    "",
    "/kiwi-init/channels/releases/tag/v0.27.5",
    "http://github.com/kiwi-init/channels/releases/tag/v0.27.5",
    "https://github.com.evil.example/kiwi-init/channels/releases/tag/v0.27.5",
    "https://github.com/someone/channels/releases/tag/v0.27.5",
    "https://user:pw@github.com/kiwi-init/channels/releases/tag/v0.27.5",
    "https://github.com:8443/kiwi-init/channels/releases/tag/v0.27.5",
    "https://github.com/kiwi-init/channels/releases",
    "https://github.com/kiwi-init/channels/releases/tag/v0.27.5?x=1",
    "https://github.com/kiwi-init/channels/releases/tag/v0.27.5/../../../x",
    "https://github.com/kiwi-init/channels/releases/tag/v0.28.0-rc.1",
    "https://github.com/kiwi-init/channels/releases/tag/v1.0.0%2F..%2Fx",
    "https://github.com/kiwi-init/channels/releases/tag/0.27.5",
    "not a url",
  ])
    expect(latestTag(repo, bad)).toBeNull();
  expect(releaseDownload(repo, "v0.27.5", "SHA256SUMS")).toBe("https://github.com/kiwi-init/channels/releases/download/v0.27.5/SHA256SUMS");
  expect(githubHop("https://release-assets.githubusercontent.com/github-production-release-asset/1/2")).toBe(true);
  expect(githubHop("https://objects.githubusercontent.com/github-production-release-asset-2e65be/1")).toBe(true);
  expect(githubHop("https://github.com/kiwi-init/channels/releases/download/v0.27.0/a")).toBe(true);
  expect(githubHop("http://objects.githubusercontent.com/x")).toBe(false);
  expect(githubHop("https://evil.example/x")).toBe(false);
});

test("a relaunch waits for this process to end, then starts the app without the old AppImage's environment (T1554)", async () => {
  const root = mkdtempSync(join(tmpdir(), "kiwi-relaunch-"));
  try {
    const out = join(root, "env");
    const exe = join(root, "app.sh");
    writeFileSync(exe, `#!/bin/sh\nenv > '${out}'\n`);
    chmodSync(exe, 0o755);
    const alive = spawnOwned(["sleep", "1"]);
    const after = relaunchAfter(alive.pid, exe, {
      PATH: process.env["PATH"],
      HOME: "/home/a",
      APPIMAGE: "/home/a/Channels.AppImage",
      APPDIR: "/tmp/.mount_old",
      ARGV0: "Channels.AppImage",
      OWD: "/home/a",
      LD_LIBRARY_PATH: "/tmp/.mount_old/Channels/bin",
      LD_PRELOAD: "/tmp/x.so",
    });
    const sh = spawnOwned(["/bin/sh", ...after.args], { env: after.env });
    await Bun.sleep(400);
    expect(existsSync(out)).toBe(false);
    await alive.exited;
    await sh.exited;
    const env = readFileSync(out, "utf8");
    expect(env).toContain("HOME=/home/a");
    for (const name of ["APPIMAGE", "APPDIR", "ARGV0", "OWD", "LD_LIBRARY_PATH", "LD_PRELOAD"]) expect(env).not.toMatch(new RegExp(`^${name}=`, "m"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an AppImage that can't write its own folder goes to ~/Applications, else $XDG_DATA_HOME/Channels, else nowhere (T1304)", () => {
  expect(appImageHome("/home/a", undefined, () => true)).toBe("/home/a/Applications/Channels.AppImage");
  expect(appImageHome("/home/a", "/data/a", (dir) => dir !== "/home/a/Applications")).toBe("/data/a/Channels/Channels.AppImage");
  expect(appImageHome("/home/a", "relative/data", (dir) => dir !== "/home/a/Applications")).toBe("/home/a/.local/share/Channels/Channels.AppImage");
  expect(appImageHome("/home/a", "/data/a", () => false)).toBeNull();
});

test("a Mac app that can't swap where it is goes to /Applications, else ~/Applications, else nowhere (T2366)", () => {
  expect(macAppHome("/Applications", "/Users/a", () => true)).toBe("/Applications/Channels.app");
  expect(macAppHome("/Applications", "/Users/a", (dir) => dir !== "/Applications")).toBe("/Users/a/Applications/Channels.app");
  expect(macAppHome("/Applications", "/Users/a", () => false)).toBeNull();
});

test("a relaunch into a Mac app opens the bundle instead of running it (T2366)", () => {
  expect(relaunchAfter(42, "/Applications/Channels.app", {}).args).toEqual(["-c", 'while kill -0 42 2>/dev/null; do sleep 0.2; done; exec open "$0"', "/Applications/Channels.app"]);
  expect(relaunchAfter(42, "/home/a/Channels.AppImage", {}).args[1]).toEndWith('exec "$0"');
});

test("a Mac that's translocated, on its disk image, in a folder it can't write, or whose last swap of this version failed can't swap itself", () => {
  const ok = () => true;
  expect(cantSwap("/private/var/folders/x/AppTranslocation/ABC/d/Channels.app", ok, false)).toBe(true);
  expect(cantSwap("/Volumes/Channels 0.20.0/Channels.app", ok, false)).toBe(true);
  expect(cantSwap("/Applications/Channels.app", (dir) => dir !== "/Applications", false)).toBe(true);
  expect(cantSwap("/Applications/Channels.app", ok, true)).toBe(true);
  expect(cantSwap("/Applications/Channels.app", ok, false)).toBe(false);
});

function swapFixture(): { root: string; parent: string; target: string; next: string; dir: string; marker: string; pid: number } {
  const root = mkdtempSync(join(tmpdir(), "kiwi-swap-"));
  const parent = join(root, "Applications");
  const target = join(parent, "Channels.app");
  const dir = join(root, "download");
  const next = join(dir, "Channels.app");
  mkdirSync(target, { recursive: true });
  mkdirSync(next, { recursive: true });
  writeFileSync(join(target, "v"), "old");
  writeFileSync(join(next, "v"), "new");
  const done = spawnOwnedSync(["true"]);
  return { root, parent, target, next, dir, marker: join(root, "update-failed"), pid: done.pid };
}

test("a swap into a folder it can't write leaves the old app and a marker, so the next launch doesn't try that version again", () => {
  const f = swapFixture();
  try {
    chmodSync(f.parent, 0o555);
    const script = swapScript({ ...f, version: "0.20.0", relaunch: false });
    expect(spawnOwnedSync(["/bin/sh", "-c", script]).exitCode).toBe(0);
    expect(readFileSync(join(f.target, "v"), "utf8")).toBe("old");
    expect(readFileSync(f.marker, "utf8")).toBe("0.20.0");
    expect(existsSync(f.dir)).toBe(false);
  } finally {
    chmodSync(f.parent, 0o755);
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("a swap that goes in replaces the app, clears an old marker and leaves no copy behind", () => {
  const f = swapFixture();
  try {
    writeFileSync(f.marker, "0.19.9");
    const script = swapScript({ ...f, version: "0.20.0", relaunch: false });
    expect(spawnOwnedSync(["/bin/sh", "-c", script]).exitCode).toBe(0);
    expect(readFileSync(join(f.target, "v"), "utf8")).toBe("new");
    expect(existsSync(f.marker)).toBe(false);
    expect(readdirSync(f.parent)).toEqual(["Channels.app"]);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("a swap never pulls the app from under a Channels that was opened again from it: the app stays, nothing is marked failed, and the download is kept for it (T1770)", async () => {
  const f = swapFixture();
  const exe = join(f.target, "Contents", "MacOS", "Channels");
  mkdirSync(join(f.target, "Contents", "MacOS"), { recursive: true });
  copyFileSync(process.execPath, exe, constants.COPYFILE_FICLONE);
  const reopened = spawnOwned([exe, "-e", "setTimeout(() => {}, 60000)"], { stdio: ["ignore", "ignore", "ignore"] });
  try {
    await Bun.sleep(500);
    const script = swapScript({ ...f, version: "0.20.0", relaunch: true });
    expect(spawnOwnedSync(["/bin/sh", "-c", script]).exitCode).toBe(0);
    expect(readFileSync(join(f.target, "v"), "utf8")).toBe("old");
    expect(readFileSync(join(f.next, "v"), "utf8")).toBe("new");
    expect(existsSync(f.marker)).toBe(false);
    expect(readdirSync(f.parent)).toEqual(["Channels.app"]);
  } finally {
    reopened.kill();
    await reopened.exited;
    rmSync(f.root, { recursive: true, force: true });
  }
}, 20_000);

test("the kiwi daemon and hook listeners running on the app's bun don't stop the swap: they outlive the app, so the update goes in", async () => {
  const f = swapFixture();
  const bun = join(f.target, "Contents", "MacOS", "bun");
  const cli = join(f.target, "Contents", "Resources", "kiwi.js");
  mkdirSync(join(f.target, "Contents", "MacOS"), { recursive: true });
  mkdirSync(join(f.target, "Contents", "Resources"), { recursive: true });
  copyFileSync(process.execPath, bun, constants.COPYFILE_FICLONE);
  writeFileSync(cli, "setTimeout(() => {}, 60000);");
  const daemon = spawnOwned([bun, "--no-env-file", "--no-install", cli, "daemon"], { stdio: ["ignore", "ignore", "ignore"] });
  try {
    await Bun.sleep(500);
    const script = swapScript({ ...f, version: "0.20.0", relaunch: false });
    expect(spawnOwnedSync(["/bin/sh", "-c", script]).exitCode).toBe(0);
    expect(readFileSync(join(f.target, "v"), "utf8")).toBe("new");
    expect(existsSync(f.dir)).toBe(false);
  } finally {
    daemon.kill();
    await daemon.exited;
    rmSync(f.root, { recursive: true, force: true });
  }
}, 20_000);

test("a Channels still closing when the swap starts doesn't stop it: the swap waits for it to go", async () => {
  const f = swapFixture();
  const exe = join(f.target, "Contents", "MacOS", "Channels");
  mkdirSync(join(f.target, "Contents", "MacOS"), { recursive: true });
  copyFileSync(process.execPath, exe, constants.COPYFILE_FICLONE);
  const closing = spawnOwned([exe, "-e", "setTimeout(() => {}, 1500)"], { stdio: ["ignore", "ignore", "ignore"] });
  try {
    await Bun.sleep(500);
    const script = swapScript({ ...f, version: "0.20.0", relaunch: false });
    expect(spawnOwnedSync(["/bin/sh", "-c", script]).exitCode).toBe(0);
    expect(readFileSync(join(f.target, "v"), "utf8")).toBe("new");
    expect(existsSync(f.dir)).toBe(false);
  } finally {
    closing.kill();
    await closing.exited;
    rmSync(f.root, { recursive: true, force: true });
  }
}, 20_000);

test("a swap into a new home makes its folder, moves the app in, leaves the old one, and says where it went (T2366)", () => {
  const f = swapFixture();
  try {
    const home = join(f.root, "home", "Applications", "Channels.app");
    const moved = join(f.root, "update-moved");
    const text = JSON.stringify({ from: f.target, to: home });
    const script = swapScript({ ...f, target: home, from: f.target, version: "0.20.0", relaunch: false, moved: { marker: moved, text } });
    expect(spawnOwnedSync(["/bin/sh", "-c", script]).exitCode).toBe(0);
    expect(readFileSync(join(home, "v"), "utf8")).toBe("new");
    expect(readFileSync(join(f.target, "v"), "utf8")).toBe("old");
    expect(readFileSync(moved, "utf8")).toBe(text);
    expect(existsSync(f.marker)).toBe(false);
    expect(existsSync(f.dir)).toBe(false);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("a swap into a new home that can't be made leaves the old app, marks the version, and says nothing moved (T2366)", () => {
  const f = swapFixture();
  const locked = join(f.root, "locked");
  mkdirSync(locked);
  try {
    chmodSync(locked, 0o555);
    const moved = join(f.root, "update-moved");
    const script = swapScript({ ...f, target: join(locked, "Applications", "Channels.app"), from: f.target, version: "0.20.0", relaunch: false, moved: { marker: moved, text: "{}" } });
    expect(spawnOwnedSync(["/bin/sh", "-c", script]).exitCode).toBe(0);
    expect(readFileSync(join(f.target, "v"), "utf8")).toBe("old");
    expect(readFileSync(f.marker, "utf8")).toBe("0.20.0");
    expect(existsSync(moved)).toBe(false);
  } finally {
    chmodSync(locked, 0o755);
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("on a Mac the app starts again through the launcher that holds its store key", () => {
  expect(startsAgain("darwin", "/Applications/Channels.app/Contents/MacOS/bun")).toBe("/Applications/Channels.app/Contents/MacOS/kiwi-launcher");
  expect(startsAgain("linux", "/opt/Channels/bin/bun")).toBe("/opt/Channels/bin/launcher");
});
