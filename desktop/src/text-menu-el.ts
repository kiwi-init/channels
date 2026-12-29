import { app, Menu, session, type BrowserWindow } from "electron";

import { spellingLanguages, textMenu, type TextMenuLang } from "./text-menu.ts";

export function checkSpelling(lang: TextMenuLang): void {
  if (process.platform === "darwin") return;
  const ses = session.defaultSession;
  ses.setSpellCheckerLanguages(spellingLanguages([...app.getPreferredSystemLanguages(), lang], ses.availableSpellCheckerLanguages));
}

export function showTextMenu(win: BrowserWindow, lang: () => TextMenuLang): void {
  const wc = win.webContents;
  wc.on("context-menu", (_e, p) => {
    const items = textMenu(p, lang(), {
      replace: (word) => wc.replaceMisspelling(word),
      learn: (word) => void wc.session.addWordToSpellCheckerDictionary(word),
    });
    if (items.length) Menu.buildFromTemplate(items).popup({ window: win, x: p.x, y: p.y, sourceType: p.menuSourceType, ...(p.frame ? { frame: p.frame } : {}) });
  });
}
