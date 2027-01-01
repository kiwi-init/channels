import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { missingDarkIcons, versionProblems } from "../desktop/scripts/el-release-check.ts";
import { icoOf } from "../desktop/scripts/ico.ts";
import { appBun } from "../desktop/src/cli.ts";
import { unpacked } from "../desktop/src/search-spawn.ts";
import { secretToolPath } from "../desktop/src/secret-tool.ts";

describe("the packed Electron app", () => {
  test("starts the search worker from the asar's unpacked side", () => {
    expect(unpacked("/Applications/Channels.app/Contents/Resources/app.asar/search.mjs")).toBe("/Applications/Channels.app/Contents/Resources/app.asar.unpacked/search.mjs");
    expect(unpacked("C:\\Channels\\resources\\app.asar\\search.mjs")).toBe("C:\\Channels\\resources\\app.asar.unpacked\\search.mjs");
    expect(unpacked("/repo/desktop/release-el/dev/search.mjs")).toBe("/repo/desktop/release-el/dev/search.mjs");
    expect(unpacked("/x/app.asar.unpacked/search.mjs")).toBe("/x/app.asar.unpacked/search.mjs");
  });

  test("reads the keyring through the secret-tool it ships, else the computer's", () => {
    expect(secretToolPath("/opt/Channels/resources", (f) => f === "/opt/Channels/resources/secret-tool")).toBe("/opt/Channels/resources/secret-tool");
    expect(secretToolPath("/opt/Channels/resources", () => false)).toBe("secret-tool");
    expect(secretToolPath(undefined, () => true)).toBe("secret-tool");
  });

  test("names no Bun as the CLI's runtime inside Electron, whose own binary is no Bun", () => {
    expect(appBun("/Applications/Channels.app/Contents/MacOS/bun", "darwin", {})).toBe(process.versions.electron ? null : "/Applications/Channels.app/Contents/MacOS/bun");
    expect(appBun("/x/bun", "linux", { APPIMAGE: "/x/Channels.AppImage" })).toBeNull();
  });
});

describe("the Windows icon", () => {
  test("is an ICO that holds each PNG as it is, with 256 written as 0", () => {
    const small = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1]);
    const big = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 2, 3]);
    const ico = icoOf([
      { size: 16, data: small },
      { size: 256, data: big },
    ]);
    const view = new DataView(ico.buffer);
    expect([view.getUint16(0, true), view.getUint16(2, true), view.getUint16(4, true)]).toEqual([0, 1, 2]);
    expect([ico[6], ico[7], view.getUint16(6 + 6, true), view.getUint32(6 + 8, true), view.getUint32(6 + 12, true)]).toEqual([16, 16, 32, 5, 38]);
    expect([ico[22], ico[23], view.getUint32(22 + 8, true), view.getUint32(22 + 12, true)]).toEqual([0, 0, 6, 43]);
    expect([...ico.subarray(38, 43)]).toEqual([...small]);
    expect([...ico.subarray(43)]).toEqual([...big]);
  });
});

describe("a release's version.json", () => {
  test("names the release bundle id, the stable channel and this version", () => {
    expect(versionProblems(JSON.stringify({ identifier: "com.kiwiinit.channels", version: "2026.12.7", channel: "stable" }), "2026.12.7")).toEqual([]);
  });

  test("is refused for a test or dev build, another channel or another version", () => {
    expect(versionProblems(JSON.stringify({ identifier: "com.kiwiinit.channels.test", version: "2026.12.6", channel: "electron" }), "2026.12.7")).toEqual([
      "version.json names com.kiwiinit.channels.test, not com.kiwiinit.channels",
      "version.json's channel is electron, not stable",
      "version.json says 2026.12.6, not 2026.12.7",
    ]);
  });
});

test("a release for Linux without one of its dark icons is refused (#3973)", () => {
  const resources = mkdtempSync(join(tmpdir(), "kiwi-dark-icons-"));
  try {
    mkdirSync(join(resources, "icons-dark"));
    for (const dir of ["16", "22", "32"]) writeFileSync(join(resources, "icons-dark", `${dir}.svg`), "<svg/>");
    expect(missingDarkIcons(resources)).toEqual(["icons-dark/48.svg is missing: Breeze Dark's taskbar would show the light icon"]);
    writeFileSync(join(resources, "icons-dark", "48.svg"), "<svg/>");
    expect(missingDarkIcons(resources)).toEqual([]);
  } finally {
    rmSync(resources, { recursive: true, force: true });
  }
});
