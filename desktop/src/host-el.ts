import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { app, clipboard, dialog, nativeTheme, shell, systemPreferences, type BrowserWindow } from "electron";

import type { Push, Pushes } from "./calls.ts";
import { childEnv } from "./child-env.ts";
import { readDropped } from "./dropped.ts";
import type { Host } from "./host.ts";
import type { HostToKeys } from "./keys-server.ts";
import { freePath } from "./save-file.ts";
import { unpackedStart } from "./unpacked.ts";
import { relaunchAfter } from "./update-asset.ts";
import { applyUpdate } from "./updater.ts";
import { windowBackground } from "./window-look.ts";

const MAX_PASTED_BYTES = 25 * 1024 * 1024;

interface Shown {
  win: BrowserWindow;
  push: <P extends Push>(name: P, value: Pushes[P]) => void;
  reload: () => void;
}

let shown: Shown | null = null;
let keysTell: (m: HostToKeys) => void = () => {};
let dropped: string[] = [];
let trayUnread: (count: number) => void = () => {};

export const attachWindow = (next: Shown): void => void (shown = next);

export function detachWindow(win: BrowserWindow): void {
  if (shown?.win === win) shown = null;
}

const shownWindow = (): Shown | null => (shown && !shown.win.isDestroyed() ? shown : null);

export const attachKeys = (tell: (m: HostToKeys) => void): void => void (keysTell = tell);

export const attachTrayUnread = (show: (count: number) => void): void => void (trayUnread = show);

export const setDropped = (paths: string[]): void => void (dropped = paths);

const accent = (): string | null => {
  try {
    const rgba = systemPreferences.getAccentColor();
    return /^[0-9a-f]{6}/i.test(rgba) ? `#${rgba.slice(0, 6).toLowerCase()}` : null;
  } catch {
    // Linux has no system accent colour for Electron to read.
    return null;
  }
};

export function elHost(identifier: string, dataDir: string): Host {
  return {
    app: {
      packaged: () => app.isPackaged,
      identifier: () => identifier,
      version: () => app.getVersion(),
      path: (name) => (name === "applications" ? "/Applications" : name === "data" ? dataDir : name === "logs" ? app.getPath("logs") : name === "exe" ? process.execPath : process.resourcesPath),
      ready: () => app.isReady(),
      relaunch: (execPath) => {
        const after = relaunchAfter(process.pid, execPath, process.env);
        spawn("/bin/sh", after.args, { detached: true, stdio: "ignore", env: { ...childEnv(after.env), ...unpackedStart(process.env, process.execPath) } }).unref();
      },
      onQuit: (fn) => void app.on("will-quit", fn),
    },
    push: (name, value) => shownWindow()?.push(name, value),
    openExternal: (url) => shell.openExternal(url),
    copyText: async (text) => {
      await clipboard.writeText(text);
      if ((await clipboard.readText()) !== text) throw new Error("the system clipboard didn't take the text");
    },
    droppedFiles: () => {
      const paths = dropped;
      dropped = [];
      return readDropped(paths);
    },
    shrinkImage: () => Promise.reject(new Error("Chromium encodes images in the page")),
    pastedImage: async () => {
      const item = (await clipboard.read()).find((i) => i.types.includes("image/png"));
      if (!item) return null;
      const png = await item.getType("image/png");
      return png.size > MAX_PASTED_BYTES ? null : { type: "image/png", data: Buffer.from(await png.arrayBuffer()).toString("base64") };
    },
    haptic: () => {},
    badge: (count) => {
      app.setBadgeCount(Math.max(0, count));
      trayUnread(count);
    },
    appearance: (appearance) => {
      nativeTheme.themeSource = appearance;
      shownWindow()?.win.setBackgroundColor(windowBackground(nativeTheme.shouldUseDarkColors));
    },
    wallpaper: async () => null,
    wallpaperImage: async () => null,
    windowControl: (action) => {
      const win = shownWindow()?.win;
      if (!win) return;
      if (action === "minimize") win.minimize();
      else if (action === "close") win.close();
      else if (win.isMaximized()) win.unmaximize();
      else win.maximize();
    },
    windowMaximized: () => shownWindow()?.win.isMaximized() ?? false,
    accentColor: accent,
    showWindow: () => {
      const win = shownWindow()?.win;
      if (!win) return;
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    },
    reload: () => shownWindow()?.reload(),
    saveDownload: async (name, text) => {
      const dir = app.getPath("downloads");
      fs.mkdirSync(dir, { recursive: true });
      const file = freePath(dir, name, (f) => fs.existsSync(f));
      fs.writeFileSync(file, text, { flag: "wx" });
      shell.showItemInFolder(file);
      return path.basename(file);
    },
    chooseFolder: async (start) => {
      const options = { defaultPath: start, properties: ["openDirectory", "createDirectory"] as ("openDirectory" | "createDirectory")[] };
      const win = shownWindow()?.win;
      const picked = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
      return picked.canceled ? null : (picked.filePaths[0] ?? null);
    },
    restartToUpdate: () => {
      const applied = applyUpdate(true);
      if (applied) app.quit();
      return applied;
    },
    tellKeys: (m) => keysTell(m),
  };
}
