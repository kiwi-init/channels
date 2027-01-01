import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { trayTitle, unreadLabel } from "../desktop/src/tray-unread.ts";

const assets = join(import.meta.dir, "..", "desktop", "assets");

describe("the tray's unread mark (#1746)", () => {
  test("counts show 1 to 9, then 9+, and nothing at zero", () => {
    expect([0, -1, Number.NaN].map(unreadLabel)).toEqual([null, null, null]);
    expect([1, 3, 9].map(unreadLabel)).toEqual(["1", "3", "9"]);
    expect([10, 250].map(unreadLabel)).toEqual(["9+", "9+"]);
  });

  test("the tray's title says how many are unread, with the same count as the badge", () => {
    expect(trayTitle(0)).toBe("Channels");
    expect(trayTitle(3)).toBe("Channels · 3 unread");
    expect(trayTitle(250)).toBe("Channels · 250 unread");
  });

  test("the Mac has its unread template next to the plain one, the @2x files the tray loads", () => {
    expect(existsSync(join(assets, "trayTemplate@2x.png"))).toBe(true);
    expect(existsSync(join(assets, "trayUnreadTemplate@2x.png"))).toBe(true);
  });
});
