import { execFile } from "node:child_process";
import path from "node:path";
import { Menu, nativeImage, nativeTheme, Tray, type MenuItemConstructorOptions, type NativeImage } from "electron";

import { trayItems, type AppMenuItem, type MenuAction, type TrayItem } from "./app-menus.ts";
import { childEnv } from "./child-env.ts";
import { electronMenu } from "./menu-template.ts";
import { tintTray, trayTitle, unreadLabel } from "./tray-unread.ts";
import type { UpdateState } from "./updater.ts";

export const setMenu = (items: readonly AppMenuItem[], act: (a: MenuAction) => void, platform: NodeJS.Platform = process.platform): void =>
  Menu.setApplicationMenu(Menu.buildFromTemplate(electronMenu(items, act, platform)));

const trayMenu = (items: TrayItem[], act: (a: MenuAction) => void): Menu =>
  Menu.buildFromTemplate(items.map((i): MenuItemConstructorOptions => (i.type === "separator" ? { type: "separator" } : { label: i.label, click: () => act(i.action) })));

export function linuxTrayHost(): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(
      "dbus-send",
      ["--session", "--print-reply", "--dest=org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus.NameHasOwner", "string:org.kde.StatusNotifierWatcher"],
      { timeout: 2000, env: childEnv() },
      (err, stdout) => resolve(!err && /boolean true/.test(stdout)),
    );
  });
}

export interface ElTray {
  refresh(update: UpdateState | null): void;
  unread(count: number): void;
  destroy(): void;
}

export function makeTray(assets: string, act: (a: MenuAction) => void, update: UpdateState | null, platform: NodeJS.Platform = process.platform): ElTray {
  const mac = platform === "darwin";
  const template = (file: string): NativeImage => {
    const img = nativeImage.createFromPath(path.join(assets, file));
    img.setTemplateImage(true);
    return img;
  };
  const base = nativeImage.createFromPath(path.join(assets, "trayTemplate@2x.png"));
  const drawn = (unread: boolean): NativeImage => {
    const dip = base.getSize();
    const [width, height] = [dip.width * 2, dip.height * 2];
    const bitmap = tintTray(new Uint8Array(base.toBitmap({ scaleFactor: 2 })), width, height, nativeTheme.shouldUseDarkColors, unread);
    return nativeImage.createFromBitmap(Buffer.from(bitmap), { width, height, scaleFactor: 2 });
  };
  const image = (unread: boolean): NativeImage => (mac ? template(unread ? "trayUnreadTemplate@2x.png" : "trayTemplate@2x.png") : drawn(unread));
  let count = 0;
  const tray = new Tray(image(false));
  tray.setToolTip("Channels");
  tray.setContextMenu(trayMenu(trayItems(update), act));
  if (!mac) tray.on("click", () => act("open"));
  const draw = (): void => {
    tray.setImage(image(unreadLabel(count) !== null));
  };
  const themed = (): void => {
    if (!mac) draw();
  };
  nativeTheme.on("updated", themed);
  return {
    refresh: (u) => tray.setContextMenu(trayMenu(trayItems(u), act)),
    unread: (next) => {
      if (next === count) return;
      const wasUnread = unreadLabel(count) !== null;
      count = next;
      if ((unreadLabel(count) !== null) !== wasUnread) draw();
      tray.setToolTip(trayTitle(count));
    },
    destroy: () => {
      nativeTheme.off("updated", themed);
      tray.destroy();
    },
  };
}
