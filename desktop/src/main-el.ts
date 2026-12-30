import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  nativeTheme,
  powerMonitor,
  protocol,
  session,
  systemPreferences,
  utilityProcess,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  type WebContents,
} from "electron";

import { RELEASE_ID } from "../scripts/bundle-ids.ts";
import { appMenu, HELP_URL, keyShortcut, textStepOf, uiCommandOf, type MenuAction } from "./app-menus.ts";
import { childGoneError, KEYS_SERVICE } from "./child-gone.ts";
import { keepDaemon } from "./bundled-daemon.ts";
import { keepLinuxEntry } from "./linux-entry.ts";
import { stopCliWork } from "./cli.ts";
import { closesTo } from "./close-action.ts";
import { JOIN_SCHEME, opensChannel, queueDeepLink } from "./deep-links.ts";
import { testVault } from "./test-store.ts";
import { answer, keysRequest } from "./bridge-answer.ts";
import { answering, BOOT, CALL, CARRIED, DROPPED, droppedPaths, fromOurPage, KEYS, KEYS_PUSH, LANGUAGE, PUSH } from "./el-bridge.ts";
import { windowManager } from "./compositor.ts";
import { fileHeaders, isPageUrl, navigation, PAGE_SCHEME, pageHeaders, pageSearch, pageUrl, permitted, served } from "./el-page.ts";
import { firstShow } from "./first-show.ts";
import { errorText, externalUrl, normalizeRelay } from "./guard.ts";
import { followPower } from "./power-el.ts";
import { attachKeys, attachTrayUnread, attachWindow, detachWindow, elHost, setDropped } from "./host-el.ts";
import { useHost } from "./host.ts";
import { handlers } from "./ipc/handlers.ts";
import { keysController, type KeysFrame, type KeysWorker } from "./keys-controller.ts";
import { elKeySources, keyService } from "./keys-el.ts";
import { answerKeys } from "./keys-host.ts";
import type { FromWorker } from "./keys-shim.ts";
import { catchMainErrors, logFile, logMainError, logMainLine } from "./main-log.ts";
import { linuxTrayHost, makeTray, setMenu } from "./menus-el.ts";
import { carriedLine, carriedPartOf } from "./old-page-carry.ts";
import { readOldPage } from "./old-page-el.ts";
import { markStart, OLD_ORIGIN, oldPlaceAt, oldPlaces, type OldRead } from "./old-page.ts";
import { openInBrowser } from "./open.ts";
import { keepPageAlive } from "./page-crash.ts";
import { hearPageErrors } from "./page-errors.ts";
import { endAfterFailure, quitOnce } from "./quit-once.ts";
import { brokenStore, mutate, openStore, personPk, snapshot, store, unreadableStore } from "./store.ts";
import { dropCopy, unusedCopy } from "./unpacked.ts";
import { appSecretTool } from "./secret-tool.ts";
import { runningAppImage, startUpdates, updateState } from "./updater.ts";
import { trackOf, v2Offered } from "./update-track.ts";
import { shellDataDir, openSealedStore, plainNote, unmarkedNote, v2Vault, waysBack } from "./store-sealed.ts";
import type { OpenStore } from "./store-v2.ts";
import { wayTaker } from "./store-ways.ts";
import { checkSpelling, showTextMenu } from "./text-menu-el.ts";
import { textMenuLang, type TextMenuLang } from "./text-menu.ts";
import { ASK_AGAIN_URL, KEYRING_GRACE_MS, keyringPage, openedWithin } from "./keyring-wait.ts";
import { unreadablePage, wayOf } from "./unreadable-store.ts";
import { TRAFFIC_LIGHTS, WINDOW_SIZE, windowBackground } from "./window-look.ts";
import { minWindowWidth } from "./window-size.ts";
import { windowStart } from "./window-start.ts";

declare const KIWI_EL_IDENTIFIER: string;
declare const KIWI_EL_CHANNEL: string;
declare const KIWI_EL_TEST: boolean;

const IDENTIFIER = KIWI_EL_IDENTIFIER;
const MAX_DROPPED = 20;
const mac = process.platform === "darwin";
const UNUSED_WEB_FEATURES = ["DIPS", "CompressionDictionaryTransport"];
const MAC_VISIBILITY_FEATURES = ["NotifyCompositorOfWindowVisibilityOnMacOs"];

const fromEnv = (name: string): string | undefined => (KIWI_EL_TEST ? process.env[name] || undefined : undefined);

const dataDir = path.resolve(fromEnv("KIWI_EL_DATA") ?? shellDataDir(IDENTIFIER, KIWI_EL_CHANNEL));
const uiRoot = path.resolve(fromEnv("KIWI_EL_UI") ?? path.join(app.getAppPath(), "ui"));
const search = (): string => pageSearch(v2Offered(trackOf(store.track, app.getVersion()), process.argv), windowManager(process.env, process.platform));

app.setName("Channels");
app.setPath("userData", path.join(dataDir, "web"));
app.setAppLogsPath(path.join(dataDir, "logs"));

protocol.registerSchemesAsPrivileged([
  { scheme: PAGE_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, codeCache: true } },
  { scheme: OLD_ORIGIN.scheme, privileges: { standard: true, secure: true } },
]);

const host = elHost(IDENTIFIER, dataDir);
useHost(host);
catchMainErrors();
hearPageErrors();
app.commandLine.appendSwitch("disable-features", UNUSED_WEB_FEATURES.join(","));
if (mac) app.commandLine.appendSwitch("enable-features", MAC_VISIBILITY_FEATURES.join(","));

const linkIn = (argv: readonly string[]): string | undefined => argv.find((a) => opensChannel(a) !== null);

function utilityWorker(file: string): KeysWorker {
  const p = utilityProcess.fork(file, [], { serviceName: KEYS_SERVICE, stdio: "inherit" });
  return {
    post: (m) => p.postMessage(m),
    onMessage: (fn) => void p.on("message", (m: FromWorker) => fn(m)),
    onExit: (fn) => void p.on("exit", () => fn()),
    kill: () => void p.kill(),
  };
}

let opened: OpenStore | null = null;

async function openTheStore(): Promise<void> {
  if (fromEnv("KIWI_EL_TEST_STORE") === "1") return openStore(testVault(dataDir));
  opened = await openSealedStore({ dir: dataDir, keys: elKeySources(keyService(IDENTIFIER, app.isPackaged)) });
  openStore(v2Vault(opened));
  for (const note of [plainNote(opened), unmarkedNote(opened)]) if (note) logMainLine(note);
}

const OPENING_ENDS_MS = 5_000;

let waitsForKeyring = false;
let opening: Promise<void> | null = null;

async function openTheStoreInView(): Promise<void> {
  opening = openTheStore().finally(() => (opening = null));
  const inTime = process.platform === "win32" || (await openedWithin(opening, KEYRING_GRACE_MS));
  if (!inTime && !quitting) {
    logMainLine(`the keyring hasn't answered in ${KEYRING_GRACE_MS} ms, so the window says it's waiting for it`);
    waitsForKeyring = true;
    createWindow();
  }
  await opening;
}

async function endOpening(): Promise<void> {
  const pending = opening;
  if (pending) liveWindow()?.hide();
  await appSecretTool().end();
  if (pending) await openedWithin(pending, OPENING_ENDS_MS);
}

let oldPage: OldRead | null = null;

async function openOldPage(): Promise<void> {
  try {
    const places = oldPlaces(IDENTIFIER, KIWI_EL_CHANNEL);
    const given = fromEnv("KIWI_EL_OLD_PAGE");
    oldPage = await readOldPage(dataDir, given ? [oldPlaceAt(path.resolve(given))] : fromEnv("KIWI_EL_DATA") ? [] : places);
    for (const problem of oldPage?.problems ?? []) logMainLine(`the older app's page storage: ${problem}`);
  } catch (e) {
    // The older app's storage never stops this one from opening; the next start tries again.
    logMainError(e);
  }
}

function carriedOver(raw: unknown): void {
  const was = oldPage;
  const got = carriedPartOf(raw);
  if (!was || !got) return;
  const part = "settings" in got ? "settings" : "images";
  const refused = "images" in got && got.images.refused > 0;
  if (was[part].length) logMainLine(carriedLine(got));
  oldPage = part === "settings" ? { ...was, settings: [] } : null;
  session.defaultSession.flushStorageData();
  markStart(dataDir, { done: refused ? [] : was.done.filter((p) => p === part), again: part === "images" && (was.late || refused) });
}

function keepMenuEntry(): void {
  const appImage = runningAppImage();
  if (!appImage) return;
  try {
    const entry = keepLinuxEntry(appImage, IDENTIFIER);
    if (entry.kind === "skipped") console.log(`Channels: no desktop entry written: ${entry.why}`);
    else if (entry.wrote.length) console.log(`Channels: the desktop entry now starts ${appImage}: wrote ${entry.wrote.join(", ")}`);
  } catch (e) {
    // A home that can't take the entry still runs the app; main.log keeps why.
    logMainError(e);
  }
}

let toPage: (frame: KeysFrame) => void = () => {};

const keys = keysController({
  spawn: () => utilityWorker(path.join(app.getAppPath(), "keys.mjs")),
  init: () => ({ type: "init", relay: store.relayUrl, dir: dataDir, seats: store.channels, person: personPk(), mine: store.computers.map((c) => c.machinePk) }),
  answer: answerKeys,
  trouble: (text) => logMainLine(`keys process: ${text}`),
  toPage: (frame) => toPage(frame),
});

function openOutside(url: string): void {
  const ext = externalUrl(url);
  if (!ext) return logMainError(new Error(`refused to open a non-http(s) link: ${url}`));
  void openInBrowser(ext, (u) => host.openExternal(u)).catch((e: unknown) => logMainError(new Error(`could not open ${ext} in the system browser`, { cause: e })));
}

function openAfterThis(): void {
  const appImage = runningAppImage();
  if (appImage) host.app.relaunch(appImage);
  else app.relaunch();
}

function startAgain(): void {
  openAfterThis();
  app.quit();
}

const takeWay = wayTaker(
  () => waysBack(opened),
  async (box) => {
    const win = liveWindow();
    return (await (win ? dialog.showMessageBox(win, box) : dialog.showMessageBox(box))).response;
  },
);

function fromUnreadablePage(url: string): boolean {
  if (!brokenStore()) return false;
  if (url === ASK_AGAIN_URL) startAgain();
  else {
    const way = wayOf(url);
    if (!way) return false;
    void takeWay(way, startAgain);
  }
  return true;
}

function shownPage(index: string): string {
  if (waitsForKeyring) return keyringPage(index, process.platform, "waiting", false);
  const broken = unreadableStore();
  if (!broken) return index;
  const ways = waysBack(opened);
  return unreadablePage(index, { ...broken, log: logFile(), ...(ways ? { ways } : {}) });
}

function lockContents(wc: WebContents): void {
  wc.setWindowOpenHandler(({ url }) => {
    openOutside(url);
    return { action: "deny" };
  });
  wc.on("will-navigate", (e) => {
    const nav = navigation(e.url);
    if (nav.kind === "page") return;
    e.preventDefault();
    if (!fromUnreadablePage(nav.url)) openOutside(nav.url);
  });
  wc.on("will-redirect", (e) => {
    if (!isPageUrl(e.url)) e.preventDefault();
  });
  wc.on("will-attach-webview", (e) => e.preventDefault());
}

function lockSession(): void {
  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((_wc, permission, done, details) => done(permitted(permission, details.requestingUrl ?? "")));
  ses.setPermissionCheckHandler((_wc, permission, origin) => permitted(permission, origin));
  ses.setDevicePermissionHandler(() => false);
  ses.on("will-download", (e, item) => {
    if (!/^(?:blob|data):/.test(item.getURL())) e.preventDefault();
  });
  ses.protocol.handle(PAGE_SCHEME, async (req) => {
    const s = served(uiRoot, req.url);
    if (s.kind === "page") {
      const index = await fs.promises.readFile(path.join(uiRoot, "index.html")).catch(() => null);
      return index ? new Response(shownPage(index.toString("utf8")), { headers: pageHeaders(store.relayUrl) }) : new Response("ui/dist isn't built: run bun run ui:build", { status: 404 });
    }
    if (s.kind === "file") {
      const body = await fs.promises.readFile(s.file).catch(() => null);
      if (body) return new Response(body, { headers: fileHeaders(s.type) });
    }
    return new Response(null, { status: 404 });
  });
}

interface Page {
  win: BrowserWindow;
  wc: WebContents;
  current: string | null;
  ready: boolean;
}

let page: Page | null = null;
let onClose = closesTo(process.platform, false, false, process.env);
let hadWindow = false;
let shownLang: TextMenuLang = "en";

const liveWindow = (): BrowserWindow | null => (page && !page.win.isDestroyed() ? page.win : null);

const ours = (e: IpcMainEvent | IpcMainInvokeEvent): boolean => !!page && e.sender === page.wc && fromOurPage(e.senderFrame, isPageUrl);

function listen(): void {
  const table = handlers(host);
  ipcMain.on(BOOT, (e) => {
    if (!page || !ours(e)) {
      logMainError(new Error(`a frame that isn't the app's page asked for the app's snapshot: ${e.senderFrame?.url ?? "gone"} (top: ${e.senderFrame?.parent === null})`));
      return void (e.returnValue = null);
    }
    if (page.current) keys.pageGone();
    page.current = crypto.randomUUID();
    e.returnValue = { snapshot: snapshot(), session: page.current, carried: oldPage && { settings: oldPage.settings, images: oldPage.images } };
  });
  ipcMain.handle(CALL, (e, name: unknown, args: unknown) => (ours(e) ? answering(() => answer(table, name, args)) : { ok: false, message: "not the app's page" }));
  ipcMain.handle(KEYS, (e, raw: unknown) => {
    const req = keysRequest(raw);
    const at = page?.current;
    if (!ours(e) || !at) return { ok: false, message: "not the app's page" };
    if (!req) return { ok: false, message: "keys takes a request with an id" };
    return answering(() => keys.request(at, req));
  });
  ipcMain.on(CARRIED, (e, raw: unknown) => {
    if (ours(e)) carriedOver(raw);
  });
  ipcMain.on(DROPPED, (e, paths: unknown) => {
    if (ours(e)) setDropped(droppedPaths(paths, MAX_DROPPED));
  });
  ipcMain.on(LANGUAGE, (e, raw: unknown) => {
    const lang = textMenuLang(raw);
    if (!ours(e) || !lang || lang === shownLang) return;
    shownLang = lang;
    checkSpelling(lang);
  });
  toPage = (frame) => {
    if (page && frame.session === page.current && !page.wc.isDestroyed()) page.wc.send(KEYS_PUSH, frame);
  };
}

function act(a: MenuAction): void {
  const step = textStepOf(a);
  if (step) return host.push("textStep", step);
  const command = uiCommandOf(a);
  if (command) {
    appWindow.open();
    return host.push("command", command);
  }
  const win = liveWindow();
  if (a === "open") appWindow.open();
  else if (a === "restart") host.restartToUpdate();
  else if (a === "quit") app.quit();
  else if (a === "reload") host.reload();
  else if (a === "help") openOutside(HELP_URL);
  else if (a === "devtools") win?.webContents.toggleDevTools();
  else if (a === "close") win?.close();
  else if (a === "fullscreen") win?.setFullScreen(!win.isFullScreen());
}

const appWindow = windowStart({
  alive: () => liveWindow() !== null,
  create: createWindow,
  reload: () => host.reload(),
  show: () => {
    if (page?.ready) host.showWindow();
  },
  openLink: queueDeepLink,
});

const linuxIcon = (): string | undefined => [path.join(process.resourcesPath, "icon.png"), path.join(app.getAppPath(), "icon.png")].find((f) => fs.existsSync(f));

function createWindow(): BrowserWindow {
  const win = new BrowserWindow({
    title: "Channels",
    width: WINDOW_SIZE.width,
    height: WINDOW_SIZE.height,
    minWidth: minWindowWidth(process.platform),
    minHeight: WINDOW_SIZE.minHeight,
    show: false,
    backgroundColor: windowBackground(nativeTheme.shouldUseDarkColors),
    ...(mac ? { titleBarStyle: "hiddenInset" as const, trafficLightPosition: TRAFFIC_LIGHTS } : process.platform === "linux" ? { frame: false, icon: linuxIcon() } : { autoHideMenuBar: true }),
    webPreferences: {
      preload: path.join(app.getAppPath(), "preload.cjs"),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
      spellcheck: true,
      navigateOnDragDrop: false,
      safeDialogs: true,
      devTools: !app.isPackaged,
    },
  });
  hadWindow = true;
  const wc = win.webContents;
  const me: Page = { win, wc, current: null, ready: false };
  page = me;
  const load = (): void => {
    if (win.isDestroyed()) return;
    me.current = null;
    void win.loadURL(pageUrl(search()));
  };
  attachWindow({
    win,
    push: (name, value) => {
      if (me.current && !wc.isDestroyed()) wc.send(PUSH, name, value);
    },
    reload: load,
  });
  followPower(wc);
  showTextMenu(win, () => shownLang);
  if (!mac)
    wc.on("before-input-event", (e, input) => {
      const a = keyShortcut(input);
      if (!a) return;
      e.preventDefault();
      act(a);
    });
  win.on("maximize", () => host.push("maximized", true));
  win.on("unmaximize", () => host.push("maximized", false));
  const first = firstShow({
    show: () => {
      if (win.isDestroyed()) return;
      me.ready = true;
      if (waitsForKeyring) win.showInactive();
      else win.show();
    },
    late: (waited) => logMainLine(`the window's page wasn't ready after ${waited} ms; showing the window anyway`),
  });
  win.once("ready-to-show", first.ready);
  const gone = keepPageAlive({
    reload: load,
    ask: async (message, buttons) => !win.isDestroyed() && (await dialog.showMessageBox(win, { type: "warning", message, buttons, defaultId: 1, cancelId: 0 })).response === 1,
    quit: () => {
      if (!win.isDestroyed()) app.quit();
    },
    log: logMainError,
    quitting: () => quitting || win.isDestroyed(),
    now: Date.now,
  });
  wc.on("render-process-gone", (_e, d) => gone(`its renderer ended (${d.reason})`));
  win.on("close", (e) => {
    if (quitting) return;
    e.preventDefault();
    if (onClose === "hide") win.hide();
    else win.minimize();
  });
  win.on("closed", () => {
    first.gone();
    detachWindow(win);
    if (page !== me) return;
    page = null;
    if (me.current) keys.pageGone();
  });
  load();
  return win;
}

function followAccent(): void {
  const push = (): void => host.push("accent", host.accentColor());
  if (mac) systemPreferences.subscribeNotification("AppleColorPreferencesChangedNotification", push);
  else if (process.platform === "win32") systemPreferences.on("accent-color-changed", push);
}

let quitting = false;
let keysStopped = false;
let unused: string | null = null;

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("open-url", (e, url) => {
    e.preventDefault();
    const link = opensChannel(url);
    if (link) appWindow.open(link);
  });
  let opensAgain = false;
  app.on("second-instance", (_e, argv) => {
    if (!quitting || !opening) return appWindow.open(linkIn(argv));
    if (!opensAgain) openAfterThis();
    opensAgain = true;
  });
  app.on("web-contents-created", (_e, wc) => lockContents(wc));
  app.on("activate", () => appWindow.open());
  app.on("child-process-gone", (_e, d) => {
    const error = childGoneError(d, keysStopped);
    if (error) logMainError(error);
  });
  app.on("window-all-closed", () => {
    if (!mac && hadWindow) app.quit();
  });
  app.on("quit", () => dropCopy(unused));
  const mayEnd = quitOnce({
    stopWork: stopCliWork,
    flushKeys: async () => {
      await endOpening();
      await keys.flush();
    },
    keysStopped: () => {
      keysStopped = true;
    },
    look: async () => {
      unused = await unusedCopy(process.env, process.execPath);
    },
    log: logMainError,
    quit: () => app.quit(),
  });
  app.on("before-quit", (e) => {
    quitting = true;
    if (!mayEnd()) e.preventDefault();
  });
  void app
    .whenReady()
    .then(async () => {
      fs.mkdirSync(dataDir, { recursive: true });
      void fs.promises.rm(path.join(dataDir, "crashes"), { recursive: true, force: true }).catch(() => undefined);
      lockSession();
      listen();
      await openTheStoreInView();
      if (quitting) return;
      const relay = normalizeRelay(fromEnv("KIWI_EL_RELAY") ?? "");
      if (relay && !brokenStore()) mutate((s) => void (s.relayUrl = relay));
      attachKeys((m) => keys.tell(m));
      const broken = brokenStore();
      if (broken) logMainError(broken);
      else keys.start();
      await openOldPage();
      checkSpelling(shownLang);
      void keepDaemon(() => quitting).catch(logMainError);
      setMenu(appMenu(process.platform, app.isPackaged), act);
      if (app.isPackaged && !KIWI_EL_TEST && IDENTIFIER === RELEASE_ID) {
        if (process.platform === "linux") keepMenuEntry();
        else app.setAsDefaultProtocolClient(JOIN_SCHEME);
      }
      powerMonitor.on("resume", () => keys.tell({ type: "nudge" }));
      nativeTheme.on("updated", () => liveWindow()?.setBackgroundColor(windowBackground(nativeTheme.shouldUseDarkColors)));
      followAccent();
      if (mac && !app.isPackaged) app.dock?.setIcon(path.join(app.getAppPath(), "icon.png"));
      let tray: ReturnType<typeof makeTray> | null = null;
      try {
        tray = makeTray(path.join(app.getAppPath(), "assets"), act, updateState());
      } catch (e) {
        // Without a tray the app still checks for updates, and closing the window minimizes it instead of hiding it out of reach.
        logMainError(e);
      }
      attachTrayUnread((count) => tray?.unread(count));
      startUpdates((u) => {
        host.push("update", u);
        tray?.refresh(u);
      });
      const trayHost = (shows: boolean): void => void (onClose = closesTo(process.platform, tray !== null, shows, process.env));
      if (process.platform === "linux") void linuxTrayHost().then(trayHost);
      else trayHost(true);
      waitsForKeyring = false;
      if (!quitting) appWindow.started(linkIn(process.argv));
    })
    .catch((err: unknown) => {
      logMainError(err);
      quitting = true;
      return endAfterFailure({
        say: () => dialog.showErrorBox("Channels couldn't start", errorText(err)),
        end: endOpening,
        log: logMainError,
        exit: () => app.exit(1),
      });
    });
}
