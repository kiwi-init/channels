import { expect, test } from "bun:test";
import { closeAction, closesTo } from "../desktop/src/close-action.ts";

test("closing hides the window when a tray icon can bring it back", () => {
  expect(closeAction(true, {})).toBe("hide");
  expect(closeAction(true, { XDG_CURRENT_DESKTOP: "GNOME" })).toBe("hide");
});

test("with no tray host, closing minimizes on desktops that keep a minimized window in reach", () => {
  expect(closeAction(false, { XDG_CURRENT_DESKTOP: "GNOME" })).toBe("minimize");
  expect(closeAction(false, { XDG_CURRENT_DESKTOP: "KDE" })).toBe("minimize");
  expect(closeAction(false, {})).toBe("minimize");
});

test("with no tray host, tiling compositors that ignore minimize hide the window, and launching Channels again brings it back", () => {
  expect(closeAction(false, { XDG_CURRENT_DESKTOP: "sway" })).toBe("hide");
  expect(closeAction(false, { XDG_CURRENT_DESKTOP: "Hyprland" })).toBe("hide");
  expect(closeAction(false, { XDG_CURRENT_DESKTOP: "niri" })).toBe("hide");
  expect(closeAction(false, { XDG_CURRENT_DESKTOP: "river" })).toBe("hide");
  expect(closeAction(false, { SWAYSOCK: "/run/user/1000/sway-ipc.sock" })).toBe("hide");
  expect(closeAction(false, { HYPRLAND_INSTANCE_SIGNATURE: "abc" })).toBe("hide");
  expect(closeAction(false, { NIRI_SOCKET: "/run/user/1000/niri.sock" })).toBe("hide");
});

test("without a tray icon closing never quits the app, so a picture that is still being sent isn't lost", () => {
  expect(closesTo("win32", false, true, {})).toBe("minimize");
  expect(closesTo("linux", false, true, { XDG_CURRENT_DESKTOP: "KDE" })).toBe("minimize");
  expect(closesTo("linux", false, true, { XDG_CURRENT_DESKTOP: "sway" })).toBe("hide");
});

test("with a tray icon closing hides the window, on Linux only once a tray host is known to show it", () => {
  expect(closesTo("win32", true, true, {})).toBe("hide");
  expect(closesTo("linux", true, true, {})).toBe("hide");
  expect(closesTo("linux", true, false, {})).toBe("minimize");
  expect(closesTo("darwin", false, false, {})).toBe("hide");
});
