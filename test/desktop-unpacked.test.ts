import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { dropUnpackedCopy, runningProcesses, unpackedCopy, unpackedStart, usedByOthers, type RunningProcess } from "../desktop/src/unpacked.ts";

const COPY = `appimage_extracted_${"a1".repeat(16)}`;
const IMAGE = "/home/x/Channels.AppImage";
const ME = 100;

let tmp = "";
let dir = "";
let exe = "";

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "unpacked-")));
  dir = join(tmp, COPY);
  exe = join(dir, "channels");
  mkdirSync(join(dir, "resources"), { recursive: true });
  writeFileSync(exe, "");
  writeFileSync(join(tmp, "kept"), "");
});

afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const running = (pid: number, parent: number, program: string | null, args = program ?? ""): RunningProcess => ({ pid, parent, exe: program, args });
const mine = (): RunningProcess[] => [running(1, 0, null, "/sbin/init"), running(90, 1, IMAGE), running(ME, 90, exe), running(101, ME, exe), running(102, 101, null, `${exe}\0--type=renderer`)];
const quit = (all: RunningProcess[] | null, env: NodeJS.ProcessEnv = {}): boolean => {
  dropUnpackedCopy({ APPDIR: dir, APPIMAGE: IMAGE, ...env }, exe, ME, () => all);
  return !existsSync(dir);
};

describe.skipIf(process.platform === "win32")("quitting an AppImage that was unpacked", () => {
  test("deletes the copy the runtime unpacked, and nothing else", () => {
    expect(quit(mine())).toBe(true);
    expect(existsSync(join(tmp, "kept"))).toBe(true);
  });

  test("keeps it while a second profile runs from it, and the last one to quit deletes it", () => {
    const second = [running(190, 1, IMAGE), running(200, 190, exe), running(201, 200, null, `${exe}\0--type=renderer`)];
    expect(quit([...mine(), ...second])).toBe(false);
    expect(quit(mine())).toBe(true);
  });

  test("keeps it while another start is still unpacking", () => {
    expect(quit([...mine(), running(190, 1, IMAGE)])).toBe(false);
  });

  test("keeps it for another person's app, whose program can't be read", () => {
    expect(quit([...mine(), running(200, 1, null, `/tmp/${COPY}/channels\0--no-sandbox`)])).toBe(false);
  });

  test("keeps it for a helper that outlives the app", () => {
    expect(quit([...mine(), running(103, ME, join(dir, "resources", "kiwi"))])).toBe(false);
  });

  test("keeps it when the person asked the runtime to", () => {
    expect(quit(mine(), { NO_CLEANUP: "1" })).toBe(false);
    expect(quit(mine(), { NO_CLEANUP: "" })).toBe(false);
  });

  test("keeps it when the running processes can't be read", () => {
    expect(quit(null)).toBe(false);
    expect(runningProcesses(join(tmp, "nothing"))).toBeNull();
  });

  test("a mounted AppImage, another app's copy and an installed app have no copy to delete", () => {
    expect(unpackedCopy({ APPDIR: "/tmp/.mount_ChanneXYZ", APPIMAGE: IMAGE }, "/tmp/.mount_ChanneXYZ/channels")).toBeNull();
    expect(unpackedCopy({ APPDIR: `/tmp/${COPY}`, APPIMAGE: IMAGE }, "/opt/channels/channels")).toBeNull();
    expect(unpackedCopy({ APPDIR: `/tmp/${COPY}` }, `/tmp/${COPY}/channels`)).toBeNull();
    expect(unpackedCopy({}, "/opt/channels/channels")).toBeNull();
  });

  test("a temp folder reached through a link is the same copy", () => {
    symlinkSync(tmp, `${tmp}-link`);
    try {
      expect(unpackedCopy({ APPDIR: join(`${tmp}-link`, COPY), APPIMAGE: IMAGE }, exe)).toBe(dir);
    } finally {
      rmSync(`${tmp}-link`);
    }
  });
});

test.skipIf(process.platform !== "linux")("a real program running from the copy keeps it until it ends", () => {
  copyFileSync("/bin/sleep", exe);
  const started = spawnSync("/bin/sh", ["-c", `chmod +x "$0"; "$0" 60 >/dev/null 2>&1 & echo $!`, exe], { encoding: "utf8" });
  const other = Number(started.stdout);
  const used = (): boolean => usedByOthers(dir, IMAGE, { pid: process.pid, exe }, runningProcesses() ?? []);
  try {
    expect(used()).toBe(true);
  } finally {
    process.kill(other, "SIGKILL");
  }
  const until = Date.now() + 5000;
  while (used() && Date.now() < until) Bun.sleepSync(10);
  expect(used()).toBe(false);
});

describe.skipIf(process.platform === "win32")("starting again after an update", () => {
  test("an unpacked app starts the new version unpacked, however it was asked to", () => {
    expect(unpackedStart({ APPDIR: dir, APPIMAGE: IMAGE }, exe)).toEqual({ APPIMAGE_EXTRACT_AND_RUN: "1" });
    expect(unpackedStart({ APPDIR: dir, APPIMAGE: IMAGE, NO_CLEANUP: "1" }, exe)).toEqual({ APPIMAGE_EXTRACT_AND_RUN: "1", NO_CLEANUP: "1" });
  });

  test("a mounted app starts as before", () => {
    expect(unpackedStart({ APPDIR: "/tmp/.mount_ChanneXYZ", APPIMAGE: IMAGE }, "/tmp/.mount_ChanneXYZ/channels")).toEqual({});
  });
});
