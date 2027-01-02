import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { iconFile, iconGroup, iconImages } from "../desktop/scripts/eb-icon.ts";
import { keptIcon, oursToChange, pinnedFolder, propertyKey, samePath, startMenuShortcut } from "../desktop/src/app-identity-eb.ts";

const images = iconImages(path.resolve(import.meta.dirname, "../desktop/build/icons-windows"));

test("the Windows icon file holds every size's picture where its entry says", () => {
  const file = iconFile(images);
  expect([file.readUInt16LE(0), file.readUInt16LE(2), file.readUInt16LE(4)]).toEqual([0, 1, images.length]);
  expect(images.map((m) => m.size)).toEqual([16, 20, 24, 30, 32, 36, 40, 48, 60, 64, 72, 80, 96, 128, 256]);
  for (const [i, { size, png }] of images.entries()) {
    const at = 6 + 16 * i;
    expect([file.readUInt8(at) || 256, file.readUInt8(at + 1) || 256]).toEqual([size, size]);
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([size, size]);
    const from = file.readUInt32LE(at + 12);
    expect(file.subarray(from, from + file.readUInt32LE(at + 8)).equals(png)).toBe(true);
  }
  expect(file.length).toBe(6 + images.reduce((sum, m) => sum + 16 + m.png.length, 0));
});

test("the icon group of an executable names its pictures by number", () => {
  const group = iconGroup(images);
  expect(group.length).toBe(6 + 14 * images.length);
  expect(images.map((_, i) => group.readUInt16LE(6 + 14 * i + 12))).toEqual(images.map((_, i) => i + 1));
  expect(images.map((_, i) => group.readUInt32LE(6 + 14 * i + 8))).toEqual(images.map((m) => m.png.length));
});

test("the taskbar identity is written under Windows' own property key", () => {
  expect(propertyKey("appId").toString("hex")).toBe("55284c9f799f394ba8d0e1d42de1d5f305000000");
});

test("only the Start menu shortcut that opens this copy of the app gets its identity", () => {
  expect(startMenuShortcut("C:\\Users\\me\\AppData\\Roaming", "Channels")).toBe("C:\\Users\\me\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Channels.lnk");
  expect(samePath("C:\\Apps\\bin\\launcher.exe", "c:\\apps\\bin\\Launcher.exe")).toBe(true);
  expect(samePath("C:\\Apps\\bin\\launcher.exe", "C:\\Other\\bin\\launcher.exe")).toBe(false);
});

test("the icon Windows is pointed at is kept under a name that changes when the icon does", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kiwi-icon-"));
  try {
    const bundled = path.join(dir, "channels.ico");
    fs.writeFileSync(bundled, iconFile(images));
    const kept = keptIcon(bundled, path.join(dir, "icons"));
    expect(path.basename(kept)).toMatch(/^channels-[0-9a-f]{12}\.ico$/);
    expect(fs.readFileSync(kept).equals(fs.readFileSync(bundled))).toBe(true);
    expect(keptIcon(bundled, path.join(dir, "icons"))).toBe(kept);
    fs.writeFileSync(bundled, iconFile(images.slice(1)));
    const next = keptIcon(bundled, path.join(dir, "icons"));
    expect(next).not.toBe(kept);
    expect(fs.readdirSync(path.join(dir, "icons")).toSorted()).toEqual([path.basename(kept), path.basename(next)].toSorted());
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("an icon file left half written by a start that died is written again, whole", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kiwi-icon-"));
  try {
    const bundled = path.join(dir, "channels.ico");
    fs.writeFileSync(bundled, iconFile(images));
    const kept = keptIcon(bundled, path.join(dir, "icons"));
    fs.rmSync(kept);
    fs.writeFileSync(`${kept}.part`, fs.readFileSync(bundled).subarray(0, 100));
    expect(keptIcon(bundled, path.join(dir, "icons"))).toBe(kept);
    expect(fs.readFileSync(kept).equals(fs.readFileSync(bundled))).toBe(true);
    expect(fs.readdirSync(path.join(dir, "icons"))).toEqual([path.basename(kept)]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a shortcut's icon is changed only when it is one Channels gave it, never one a person chose", () => {
  const app = "C:\\Users\\me\\AppData\\Local\\com.kiwiinit.channels\\stable";
  const launcher = `${app}\\app\\bin\\launcher.exe`;
  const bundled = `${app}\\app\\Resources\\app\\assets\\channels.ico`;
  const dir = `${app}\\icons`;
  const ours = (current: string): boolean => oursToChange(current, launcher, bundled, dir, { LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local" });
  expect(ours("")).toBe(true);
  expect(ours(launcher.toUpperCase())).toBe(true);
  expect(ours(bundled)).toBe(true);
  expect(ours(`${dir}\\channels-0123456789ab.ico`)).toBe(true);
  expect(ours("%LOCALAPPDATA%\\com.kiwiinit.channels\\stable\\icons\\channels-0123456789ab.ico")).toBe(true);
  expect(ours(`${dir}\\mine.ico`)).toBe(false);
  expect(ours("C:\\Users\\me\\Pictures\\channels-0123456789ab.ico")).toBe(false);
  expect(ours("C:\\Windows\\System32\\shell32.dll")).toBe(false);
});

test("the shortcuts a person pinned to the taskbar are looked for where Windows keeps them", () => {
  expect(pinnedFolder("C:\\Users\\me\\AppData\\Roaming")).toBe("C:\\Users\\me\\AppData\\Roaming\\Microsoft\\Internet Explorer\\Quick Launch\\User Pinned\\TaskBar");
});
