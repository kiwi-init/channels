import { describe, expect, test } from "bun:test";

import { appMenu, heldClose, keyShortcut, menuAccelerator, type AppMenuItem, type KeyInput, type MenuAction } from "../desktop/src/app-menus.ts";
import { electronMenu } from "../desktop/src/menu-template.ts";
import { tintTray } from "../desktop/src/tray-unread.ts";

const key = (k: string, mods: Partial<KeyInput> = {}): KeyInput => ({ type: "keyDown", key: k, control: true, meta: false, shift: false, alt: false, isAutoRepeat: false, ...mods });

type Item = { label?: string; role?: string; accelerator?: string; submenu?: Item[]; click?: () => void; type?: string };

const find = (items: Item[], label: string): Item | undefined => {
  for (const i of items) {
    if (i.label === label) return i;
    const inner = i.submenu && find(i.submenu, label);
    if (inner) return inner;
  }
  return undefined;
};

describe("Electron's menu", () => {
  test("accelerators read Cmd as Command on a Mac and Ctrl elsewhere", () => {
    expect(menuAccelerator(",", "darwin")).toBe("Command+,");
    expect(menuAccelerator("Cmd+Shift+d", "darwin")).toBe("Command+Shift+D");
    expect(menuAccelerator("Ctrl+Cmd+f", "darwin")).toBe("Ctrl+Command+F");
    expect(menuAccelerator("n", "linux")).toBe("Ctrl+N");
    expect(menuAccelerator(undefined, "linux")).toBeUndefined();
  });

  test("items run their action, and Mac-only roles stay off Linux and Windows", () => {
    const acted: MenuAction[] = [];
    const mac = electronMenu(appMenu("darwin"), (a) => acted.push(a), "darwin") as Item[];
    expect(mac.map((i) => i.label)).toEqual(["Channels", "File", "Edit", "View", "Go", "Window", "Help"]);
    expect(find(mac, "Settings…")?.accelerator).toBe("Command+,");
    expect(find(mac, "Hide Channels")).toMatchObject({ role: "hide", accelerator: "Command+H" });
    find(mac, "New Channel…")?.click?.();
    find(mac, "Channel 3")?.click?.();
    expect(acted).toEqual(["ui-new-channel", "ui-channel-3"]);
    const linux = electronMenu(appMenu("linux", true), () => {}, "linux") as Item[];
    expect(linux.map((i) => i.label)).toEqual(["File", "Edit", "View", "Go", "Window", "Help"]);
    expect(find(linux, "Toggle Developer Tools")).toBeUndefined();
    expect(find(linux, "Window")?.submenu?.map((i) => i.role ?? i.type)).toEqual(["minimize", "separator"]);
    expect(find(linux, "Reload")?.accelerator).toBe("Ctrl+R");
  });
});

describe("Linux and Windows shortcuts", () => {
  test("map the window's keys to the menu's actions", () => {
    expect([key("="), key("+", { shift: true }), key("-"), key("0"), key("r"), key("R"), key("q"), key("w"), key(","), key("n"), key("1"), key("9")].map(keyShortcut)).toEqual([
      "text-bigger",
      "text-bigger",
      "text-smaller",
      "text-reset",
      "reload",
      "reload",
      "quit",
      "close",
      "ui-settings",
      "ui-new-channel",
      "ui-channel-1",
      "ui-channel-9",
    ]);
    expect(keyShortcut(key("F11", { control: false }))).toBe("fullscreen");
  });

  test("every key the menu shows does in the window what the menu does, or is left to the page", () => {
    const shown = (items: readonly AppMenuItem[]): [string, MenuAction][] =>
      items.flatMap((i): [string, MenuAction][] => ("submenu" in i ? shown(i.submenu) : "action" in i && i.accelerator ? [[i.accelerator, i.action]] : []));
    const keys = shown(appMenu("win32"));
    const left = keys.filter(([k]) => keyShortcut(key(k)) === null).map(([, action]) => action);
    expect(left).toEqual(["ui-find", "ui-sidebar", "ui-jump", "ui-back", "ui-forward"]);
    expect(keys.filter(([k, action]) => ![null, action].includes(keyShortcut(key(k))))).toEqual([]);
  });

  test("only the first press of a held Close counts, on every system; other held keys go on", () => {
    const again = { isAutoRepeat: true };
    const mac = { control: false, meta: true };
    expect([heldClose(key("w"), "linux"), heldClose(key("w", again), "linux"), heldClose(key("w", again), "win32")]).toEqual([false, true, true]);
    expect([heldClose(key("w", mac), "darwin"), heldClose(key("w", { ...mac, ...again }), "darwin")]).toEqual([false, true]);
    expect([heldClose(key("=", again), "linux"), heldClose(key("w", { control: false, ...again }), "linux"), heldClose(key("w", again), "darwin")]).toEqual([false, false, false]);
  });

  test("leave typing, other modifiers and key-ups alone", () => {
    expect(keyShortcut(key("r", { control: false }))).toBeNull();
    expect(keyShortcut(key("q", { control: false }))).toBeNull();
    expect(keyShortcut(key("v"))).toBeNull();
    expect(keyShortcut(key("r", { alt: true }))).toBeNull();
    expect(keyShortcut(key("w", { shift: true }))).toBeNull();
    expect(keyShortcut(key("r", { type: "keyUp" }))).toBeNull();
  });
});

describe("the tray icon drawn for Linux and Windows", () => {
  const glyph = (size: number): Uint8Array => {
    const px = new Uint8Array(size * size * 4);
    for (let i = 3; i < px.length; i += 4) px[i] = 200;
    return px;
  };
  const at = (px: Uint8Array, size: number, x: number, y: number): number[] => [...px.subarray((y * size + x) * 4, (y * size + x) * 4 + 4)];

  test("keeps the glyph's shape and takes the theme's shade", () => {
    expect(at(tintTray(glyph(32), 32, 32, true, false), 32, 4, 28)).toEqual([255, 255, 255, 200]);
    expect(at(tintTray(glyph(32), 32, 32, false, false), 32, 4, 28)).toEqual([0, 0, 0, 200]);
  });

  test("an unread count adds the alert dot, cut out from the glyph", () => {
    const px = tintTray(glyph(32), 32, 32, true, true);
    expect(at(px, 32, 23, 8)).toEqual([0x59, 0x62, 0xff, 255]);
    expect(at(px, 32, 23, 18)[3]).toBe(0);
    expect(at(px, 32, 4, 28)).toEqual([255, 255, 255, 200]);
  });
});
