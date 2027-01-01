import { describe, expect, test } from "bun:test";
import { windowManager } from "../desktop/src/compositor.ts";

describe("the window manager the app tells the page about (#3317)", () => {
  test("a floating Linux desktop, where the frameless window draws its own controls", () => {
    expect(windowManager({ WAYLAND_DISPLAY: "wayland-0", XDG_CURRENT_DESKTOP: "KDE" }, "linux")).toBe("floating");
    expect(windowManager({ DISPLAY: ":0", XDG_CURRENT_DESKTOP: "GNOME" }, "linux")).toBe("floating");
    expect(windowManager({}, "linux")).toBe("floating");
  });
  test("a tiling Linux desktop, which manages the window without controls", () => {
    expect(windowManager({ SWAYSOCK: "/run/sway.sock" }, "linux")).toBe("tiling");
    expect(windowManager({ HYPRLAND_INSTANCE_SIGNATURE: "abc" }, "linux")).toBe("tiling");
    expect(windowManager({ NIRI_SOCKET: "/run/niri.sock" }, "linux")).toBe("tiling");
    expect(windowManager({ XDG_CURRENT_DESKTOP: "river" }, "linux")).toBe("tiling");
  });
  test("a Mac or Windows window keeps the system's own controls", () => {
    expect(windowManager({ SWAYSOCK: "/run/sway.sock" }, "darwin")).toBeNull();
    expect(windowManager({}, "win32")).toBeNull();
  });
});
