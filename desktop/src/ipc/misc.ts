import os from "node:os";
import path from "node:path";

import type { Serves } from "../calls.ts";
import { takeDeepLink } from "../deep-links.ts";
import { textOf } from "../given.ts";
import { externalUrl } from "../guard.ts";
import type { Host } from "../host.ts";
import { logMainError } from "../main-log.ts";
import { openInBrowser } from "../open.ts";
import { MAX_SAVE_BYTES, savedName } from "../save-file.ts";
import { computerUser } from "../computer-user.ts";
import { keysAtRest } from "../store.ts";
import { checkForUpdate, dismissMovedApp, movedApp, updateState } from "../updater.ts";

const isWhole = (v: unknown): v is number => Number.isSafeInteger(v);

export function miscCalls(
  host: Host,
): Serves<
  | "keysAtRest"
  | "getUpdate"
  | "installUpdate"
  | "checkUpdate"
  | "movedApp"
  | "dismissMovedApp"
  | "openExternal"
  | "copyText"
  | "getDeepLink"
  | "setBadge"
  | "pageDrawn"
  | "setAppearance"
  | "windowControl"
  | "windowMaximized"
  | "closeTaken"
  | "saveFile"
  | "chooseFolder"
  | "computerUser"
> {
  return {
    keysAtRest: () => keysAtRest(),
    getUpdate: () => updateState(),
    installUpdate: () => host.restartToUpdate(),
    checkUpdate: () => checkForUpdate(),
    movedApp: () => movedApp(),
    dismissMovedApp: () => dismissMovedApp(),
    openExternal: async (url) => {
      const ext = externalUrl(url);
      if (!ext) {
        logMainError(new Error(`refused to open a non-http(s) link: ${url}`));
        throw new Error("only http(s) links open outside");
      }
      try {
        await openInBrowser(ext, (u) => host.openExternal(u));
      } catch (err) {
        logMainError(new Error(`could not open ${ext} in the system browser: ${err instanceof Error ? err.message : String(err)}`, { cause: err }));
        throw err;
      }
    },
    copyText: (text) => {
      if (typeof text !== "string" || Buffer.byteLength(text) > MAX_SAVE_BYTES) throw new Error("that text is too big to copy");
      return host.copyText(text);
    },
    getDeepLink: () => takeDeepLink(),
    setBadge: (count) => {
      if (!isWhole(count) || count < 0) throw new Error("a badge is a count of zero or more");
      host.badge(count);
    },
    pageDrawn: () => host.pageDrawn(),
    setAppearance: (appearance) => {
      if (appearance !== "system" && appearance !== "light" && appearance !== "dark") throw new Error("an appearance is system, light or dark");
      host.appearance(appearance);
    },
    saveFile: (name, text) => {
      if (typeof text !== "string" || Buffer.byteLength(text) > MAX_SAVE_BYTES) throw new Error("that file is too big to save");
      return host.saveDownload(savedName(textOf(name, "a file's name")), text);
    },
    chooseFolder: (start) => {
      if (typeof start !== "string" || start.length > 4096) throw new Error("a starting folder is a path");
      const home = os.homedir();
      const from = start.trim() === "" ? home : start.trim().replace(/^~(?=$|\/)/, home);
      return host.chooseFolder(path.isAbsolute(from) ? from : home);
    },
    windowControl: (action) => {
      if (action !== "minimize" && action !== "maximize" && action !== "close") throw new Error("a window control is minimize, maximize or close");
      host.windowControl(action);
    },
    windowMaximized: () => host.windowMaximized(),
    closeTaken: (request) => {
      if (!isWhole(request)) throw new Error("a close request is a whole number");
      return host.closeTaken(request);
    },
    computerUser,
  };
}
