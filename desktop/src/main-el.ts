import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { app, BrowserWindow, dialog, ipcMain, nativeTheme, protocol, session, utilityProcess, type IpcMainEvent, type IpcMainInvokeEvent, type WebContents } from "electron";

import { RELEASE_ID } from "../scripts/bundle-ids.ts";
import { testVault } from "./eb-test-store.ts";
import { answer, keysRequest } from "./eb-bridge.ts";
import { answering, BOOT, CALL, DROPPED, droppedPaths, fromOurPage, KEYS, KEYS_PUSH, PUSH } from "./el-bridge.ts";
import { fileHeaders, isPageUrl, navigation, PAGE_SCHEME, pageHeaders, pageUrl, permitted, served } from "./el-page.ts";
import { externalUrl, normalizeRelay } from "./guard.ts";
import { followPower } from "./power-el.ts";
import { attachKeys, attachWindow, elHost, setDropped } from "./host-el.ts";
import { useHost } from "./host.ts";
import { handlers } from "./ipc/handlers.ts";
import { keysController, type KeysFrame, type KeysWorker } from "./keys-eb.ts";
import { elKeySources, keyService } from "./keys-el.ts";
import { answerKeys } from "./keys-host.ts";
import type { FromWorker } from "./keys-shim.ts";
import { catchMainErrors, logMainError } from "./main-log.ts";
import { openInBrowser } from "./open.ts";
import { keepPageAlive } from "./page-crash.ts";
import { brokenStore, mutate, openStore, personPk, snapshot, store } from "./store.ts";
import { ebDataDir, openEbStore, plainNote, unmarkedNote, v2Vault } from "./store-eb.ts";
import { TRAFFIC_LIGHTS, WINDOW_SIZE, windowBackground } from "./window-look.ts";
import { minWindowWidth } from "./window-size.ts";

const IDENTIFIER = `${RELEASE_ID}.dev`;
const MAX_DROPPED = 20;
const mac = process.platform === "darwin";

const dataDir = process.env["KIWI_EL_DATA"] ? path.resolve(process.env["KIWI_EL_DATA"]) : ebDataDir(IDENTIFIER, "electron");
const uiRoot = path.resolve(process.env["KIWI_EL_UI"] ?? path.join(app.getAppPath(), "ui"));
const search = process.argv.includes("--v2") ? "v2" : "";

app.setName("Channels");
app.setPath("userData", path.join(dataDir, "web"));
app.setAppLogsPath(path.join(dataDir, "logs"));

protocol.registerSchemesAsPrivileged([{ scheme: PAGE_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, codeCache: true } }]);

const host = elHost(IDENTIFIER, dataDir);
useHost(host);
catchMainErrors();

function utilityWorker(file: string): KeysWorker {
  const p = utilityProcess.fork(file, [], { serviceName: "Channels Keys", stdio: "inherit" });
  return {
    post: (m) => p.postMessage(m),
    onMessage: (fn) => void p.on("message", (m: FromWorker) => fn(m)),
    onExit: (fn) => void p.on("exit", () => fn()),
    kill: () => void p.kill(),
  };
}

async function openTheStore(): Promise<void> {
  if (process.env["KIWI_EL_TEST_STORE"] === "1") return openStore(testVault(dataDir));
  const opened = await openEbStore({ dir: dataDir, keys: elKeySources(keyService(IDENTIFIER, app.isPackaged)) });
  openStore(v2Vault(opened));
  for (const note of [plainNote(opened), unmarkedNote(opened)]) if (note) logMainError(new Error(note));
}

let toPage: (frame: KeysFrame) => void = () => {};

const keys = keysController({
  spawn: () => utilityWorker(path.join(app.getAppPath(), "keys.mjs")),
  init: () => ({ type: "init", relay: store.relayUrl, dir: dataDir, seats: store.channels, person: personPk(), mine: store.computers.map((c) => c.machinePk) }),
  answer: answerKeys,
  toPage: (frame) => toPage(frame),
});

function openOutside(url: string): void {
  const ext = externalUrl(url);
  if (!ext) return logMainError(new Error(`refused to open a non-http(s) link: ${url}`));
  void openInBrowser(ext, (u) => host.openExternal(u)).catch((e: unknown) => logMainError(new Error(`could not open ${ext} in the system browser`, { cause: e })));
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
    openOutside(nav.url);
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
      return index ? new Response(index, { headers: pageHeaders(store.relayUrl) }) : new Response("ui/dist isn't built: run bun run ui:build", { status: 404 });
    }
    if (s.kind === "file") {
      const body = await fs.promises.readFile(s.file).catch(() => null);
      if (body) return new Response(body, { headers: fileHeaders(s.type) });
    }
    return new Response(null, { status: 404 });
  });
}

function createWindow(): BrowserWindow {
  const win = new BrowserWindow({
    title: "Channels",
    width: WINDOW_SIZE.width,
    height: WINDOW_SIZE.height,
    minWidth: minWindowWidth(process.platform),
    minHeight: WINDOW_SIZE.minHeight,
    show: false,
    backgroundColor: windowBackground(nativeTheme.shouldUseDarkColors),
    ...(mac ? { titleBarStyle: "hiddenInset" as const, trafficLightPosition: TRAFFIC_LIGHTS } : process.platform === "linux" ? { frame: false } : {}),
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
  const wc = win.webContents;
  const table = handlers(host);
  let current: string | null = null;
  const ours = (e: IpcMainEvent | IpcMainInvokeEvent): boolean => e.sender === wc && fromOurPage(e.senderFrame, isPageUrl);
  ipcMain.on(BOOT, (e) => {
    if (!ours(e)) {
      logMainError(new Error(`a frame that isn't the app's page asked for the app's snapshot: ${e.senderFrame?.url ?? "gone"} (top: ${e.senderFrame?.parent === null})`));
      return void (e.returnValue = null);
    }
    if (current) keys.pageGone();
    current = crypto.randomUUID();
    e.returnValue = { snapshot: snapshot(), session: current };
  });
  ipcMain.handle(CALL, (e, name: unknown, args: unknown) => (ours(e) ? answering(() => answer(table, name, args)) : { ok: false, message: "not the app's page" }));
  ipcMain.handle(KEYS, (e, raw: unknown) => {
    const req = keysRequest(raw);
    const at = current;
    if (!ours(e) || !at) return { ok: false, message: "not the app's page" };
    if (!req) return { ok: false, message: "keys takes a request with an id" };
    return answering(() => keys.request(at, req));
  });
  ipcMain.on(DROPPED, (e, paths: unknown) => {
    if (ours(e)) setDropped(droppedPaths(paths, MAX_DROPPED));
  });
  toPage = (frame) => {
    if (frame.session === current && !wc.isDestroyed()) wc.send(KEYS_PUSH, frame);
  };
  const load = (): void => {
    current = null;
    void win.loadURL(pageUrl(search));
  };
  attachWindow({
    win,
    push: (name, value) => {
      if (current && !wc.isDestroyed()) wc.send(PUSH, name, value);
    },
    reload: load,
  });
  followPower(wc);
  win.on("maximize", () => host.push("maximized", true));
  win.on("unmaximize", () => host.push("maximized", false));
  win.once("ready-to-show", () => win.show());
  const gone = keepPageAlive({
    reload: load,
    ask: async (message, buttons) => (await dialog.showMessageBox(win, { type: "warning", message, buttons, defaultId: 1, cancelId: 0 })).response === 1,
    quit: () => app.quit(),
    log: logMainError,
    quitting: () => quitting,
    now: Date.now,
  });
  wc.on("render-process-gone", (_e, d) => gone(`its renderer ended (${d.reason})`));
  win.on("close", (e) => {
    if (quitting || !mac) return;
    e.preventDefault();
    win.hide();
  });
  load();
  return win;
}

let quitting = false;
let flushed = false;

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", () => host.showWindow());
  app.on("web-contents-created", (_e, wc) => lockContents(wc));
  app.on("activate", () => host.showWindow());
  app.on("window-all-closed", () => {
    if (!mac) app.quit();
  });
  app.on("before-quit", (e) => {
    quitting = true;
    if (flushed) return;
    e.preventDefault();
    void keys
      .flush()
      .catch(() => {})
      .finally(() => {
        flushed = true;
        app.quit();
      });
  });
  void app.whenReady().then(async () => {
    fs.mkdirSync(dataDir, { recursive: true });
    await openTheStore();
    const relay = normalizeRelay(process.env["KIWI_EL_RELAY"] ?? "");
    if (relay && !brokenStore()) mutate((s) => void (s.relayUrl = relay));
    lockSession();
    attachKeys((m) => keys.tell(m));
    keys.start();
    createWindow();
  });
}
