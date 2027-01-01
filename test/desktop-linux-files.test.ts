import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { appImageName, BREEZE_DARK_APPS, desktopEntry } from "../desktop/scripts/linux-files.ts";

describe("the Linux AppImage (T444)", () => {
  test("keeps today's asset name, which the site's downloads and the updater look for, and no .deb is offered", () => {
    expect(appImageName("0.26.0", "x64")).toBe("Channels-0.26.0-linux-x86_64.AppImage");
    expect(appImageName("0.26.0", "arm64")).toBe("Channels-0.26.0-linux-aarch64.AppImage");
    const site = readFileSync(new URL("../site/app.js", import.meta.url), "utf8");
    const version = /Channels-(\d+\.\d+\.\d+)-linux/.exec(site)?.[1] ?? "";
    expect(site).toContain(appImageName(version, "x64"));
    expect(site).not.toContain(".deb");
  });

  test("the .desktop entry opens kiwi:// links and names the icon the AppImage carries", () => {
    const entry = desktopEntry("channels-desktop");
    expect(entry).toContain("Name=Channels\n");
    expect(entry).toContain("Exec=channels-desktop %U\n");
    expect(entry).toContain("StartupWMClass=Channels\n");
    expect(entry).toContain("StartupNotify=true\n");
    expect(entry).toContain("MimeType=x-scheme-handler/kiwi;\n");
    expect(entry).toContain("Icon=channels-desktop\n");
    expect(entry).not.toContain("X-AppImage-Version");
    expect(desktopEntry("channels-desktop", "0.26.0")).toContain("X-AppImage-Version=0.26.0\n");
  });

  test("the dark icons go into breeze-dark's own app folders (#2015)", () => {
    expect(BREEZE_DARK_APPS.map((a) => a.dir)).toEqual(["16", "22", "32", "48"]);
  });
});
