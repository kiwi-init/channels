import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { dropCopy, unpackedCopy, unpackedStart, unusedCopy, usedByOthers } from "../desktop/src/unpacked.ts";

const COPY = `appimage_extracted_${randomBytes(16).toString("hex")}`;
const IMAGE = "/home/x/Unpacked-Test.AppImage";
const MACHINE = "pid:[4026531836]";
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

interface Fake {
  pid: number;
  parent: number;
  exe?: string;
  args: string[];
}

const mine = (): Fake[] => [
  { pid: 1, parent: 0, args: ["/sbin/init"] },
  { pid: 2, parent: 0, args: [] },
  { pid: 90, parent: 1, exe: IMAGE, args: [IMAGE] },
  { pid: ME, parent: 90, exe, args: [exe] },
  { pid: 101, parent: ME, exe, args: [exe, "--type=zygote"] },
  { pid: 102, parent: 101, args: [exe, "--type=renderer"] },
];

function procOf(all: readonly Fake[], namespace = MACHINE): string {
  const proc = mkdtempSync(join(tmp, "proc-"));
  mkdirSync(join(proc, "self", "ns"), { recursive: true });
  symlinkSync(namespace, join(proc, "self", "ns", "pid"));
  for (const p of all) {
    const at = join(proc, String(p.pid));
    mkdirSync(at);
    writeFileSync(join(at, "stat"), `${p.pid} (a (b) c) S ${p.parent} 1 1`);
    writeFileSync(join(at, "cmdline"), p.args.map((a) => `${a}\0`).join(""));
    if (p.exe) symlinkSync(p.exe, join(at, "exe"));
  }
  return proc;
}

async function quit(others: readonly Fake[] = [], { env = {}, namespace = MACHINE }: { env?: NodeJS.ProcessEnv; namespace?: string } = {}): Promise<boolean> {
  const proc = procOf([...mine(), ...others], namespace);
  dropCopy(await unusedCopy({ APPDIR: dir, APPIMAGE: IMAGE, ...env }, exe, ME, (copy) => usedByOthers(copy, proc)));
  return !existsSync(dir);
}

describe.skipIf(process.platform === "win32")("quitting an AppImage that was unpacked", () => {
  test("deletes the copy the runtime unpacked, and nothing else", async () => {
    expect(await quit()).toBe(true);
    expect(existsSync(join(tmp, "kept"))).toBe(true);
  });

  test("keeps it while a second profile runs from it, and the last one to quit deletes it", async () => {
    const second = [
      { pid: 190, parent: 1, exe: IMAGE, args: [IMAGE] },
      { pid: 200, parent: 190, exe, args: [exe] },
      { pid: 201, parent: 200, args: [exe, "--type=renderer"] },
    ];
    expect(await quit(second)).toBe(false);
    expect(await quit()).toBe(true);
  });

  test("keeps it for a page of another profile alone", async () => {
    expect(await quit([{ pid: 201, parent: 1, args: [exe, "--type=renderer"] }])).toBe(false);
  });

  test("keeps it while another start is still unpacking", async () => {
    expect(await quit([{ pid: 190, parent: 1, exe: IMAGE, args: [IMAGE] }])).toBe(false);
    expect(await quit([{ pid: 190, parent: 1, exe: "/media/usb/Unpacked-Test.AppImage", args: ["x"] }])).toBe(false);
  });

  test("keeps it for a start of the version an update has just replaced", async () => {
    expect(await quit([{ pid: 190, parent: 1, exe: `${IMAGE} (deleted)`, args: ["x"] }])).toBe(false);
  });

  test("keeps it for another person's start or app, whose program can't be read", async () => {
    expect(await quit([{ pid: 190, parent: 1, args: ["./Unpacked-Test.AppImage", "--appimage-extract-and-run"] }])).toBe(false);
    expect(await quit([{ pid: 200, parent: 1, args: [`/tmp/${COPY}/channels`, "--no-sandbox"] }])).toBe(false);
  });

  test("keeps it for a helper of ours that isn't one of Electron's own", async () => {
    const helper = join(dir, "resources", "kiwi");
    expect(await quit([{ pid: 103, parent: ME, exe: helper, args: [helper, "daemon"] }])).toBe(false);
    expect(await quit([{ pid: 103, parent: ME, args: [helper, "daemon"] }])).toBe(false);
    expect(await quit([{ pid: 103, parent: ME, exe, args: [exe] }])).toBe(false);
    expect(await quit([{ pid: 103, parent: ME, args: [`${exe}-helper`, "--type=worker"] }])).toBe(false);
    expect(await quit([{ pid: 103, parent: ME, args: [exe, "--no--type=worker"] }])).toBe(false);
  });

  test("keeps it for a page whose parent has gone, so nobody can say whose it is", async () => {
    expect(await quit([{ pid: 104, parent: 999, args: [exe, "--type=renderer"] }])).toBe(false);
  });

  test("keeps it when the person asked the runtime to", async () => {
    expect(await quit([], { env: { NO_CLEANUP: "1" } })).toBe(false);
    expect(await quit([], { env: { NO_CLEANUP: "" } })).toBe(false);
  });

  test("keeps it in a container, which doesn't see the machine's other processes", async () => {
    expect(await quit([], { namespace: "pid:[4026532999]" })).toBe(false);
  });

  test("keeps it when the running processes can't be read", async () => {
    expect(await usedByOthers({ dir, image: IMAGE, exe, pid: ME }, join(tmp, "nothing"))).toBe(true);
  });

  test("keeps it, and quits, when looking takes too long", async () => {
    const began = performance.now();
    expect(await unusedCopy({ APPDIR: dir, APPIMAGE: IMAGE }, exe, ME, () => new Promise(() => {}))).toBeNull();
    expect(performance.now() - began).toBeLessThan(2000);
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

const seesAll = process.platform === "linux" && readlinkSync("/proc/self/ns/pid") === MACHINE;

test.skipIf(!seesAll)("a real program running from the copy keeps it until it ends", async () => {
  copyFileSync("/bin/sh", exe);
  chmodSync(exe, 0o755);
  const used = (): Promise<boolean> => usedByOthers({ dir, image: IMAGE, exe, pid: process.pid });
  const other = spawn(exe, ["-c", "read line"], { stdio: ["pipe", "ignore", "inherit"] });
  const ended = once(other, "exit");
  try {
    await once(other, "spawn");
    expect(await used()).toBe(true);
    expect(other.exitCode).toBeNull();
  } finally {
    other.kill("SIGKILL");
    await ended;
  }
  expect(await used()).toBe(false);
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
