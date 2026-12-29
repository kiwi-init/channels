import fs from "node:fs";
import path from "node:path";

import { BrowserWindow, session } from "electron";

import { IMAGES, type Carried } from "./old-page-carry.ts";
import { copyChromium, dropScratch, freshScratch, OLD_ORIGIN, partsLeft, readWebkit, reason, type OldPlace, type OldRead, type Part } from "./old-page.ts";
import { openFile } from "./sqlite-node.ts";

const ORIGIN = `${OLD_ORIGIN.scheme}://${OLD_ORIGIN.host}/`;
const PATIENCE_MS = 15_000;

const READ = `(async () => {
  const settings = Object.entries(localStorage);
  if (!(await indexedDB.databases()).some((d) => d.name === ${JSON.stringify(IMAGES.db)})) return { settings, images: [] };
  const db = await new Promise((ok, no) => {
    const r = indexedDB.open(${JSON.stringify(IMAGES.db)});
    r.onsuccess = () => ok(r.result);
    r.onerror = () => no(r.error);
  });
  if (!db.objectStoreNames.contains(${JSON.stringify(IMAGES.store)})) return { settings, images: [] };
  const store = db.transaction(${JSON.stringify(IMAGES.store)}).objectStore(${JSON.stringify(IMAGES.store)});
  const all = (r) => new Promise((ok, no) => {
    r.onsuccess = () => ok(r.result);
    r.onerror = () => no(r.error);
  });
  const [keys, values] = await Promise.all([all(store.getAllKeys()), all(store.getAll())]);
  return { settings, images: keys.map((k, i) => [String(k), values[i]]) };
})()`;

async function ownPage(profile: string): Promise<Carried> {
  const ses = session.fromPath(profile, { cache: false });
  ses.protocol.handle(OLD_ORIGIN.scheme, () => new Response("<!doctype html>", { headers: { "content-type": "text/html" } }));
  const win = new BrowserWindow({ show: false, webPreferences: { session: ses, sandbox: true, contextIsolation: true, nodeIntegration: false } });
  let timer: NodeJS.Timeout | undefined;
  try {
    const late = new Promise<never>((_, no) => {
      timer = setTimeout(() => no(new Error("the old page took too long")), PATIENCE_MS);
    });
    const read = async (): Promise<Carried> => {
      await win.loadURL(ORIGIN);
      return (await win.webContents.executeJavaScript(READ)) as Carried;
    };
    return await Promise.race([read(), late]);
  } finally {
    clearTimeout(timer);
    win.destroy();
    void ses.clearStorageData().catch(() => {
      // Only this start's copy: what stays of it goes with its folder at the next start.
    });
  }
}

async function readChromium(dir: string, scratch: string, parts: readonly Part[]): Promise<OldRead> {
  const profile = path.join(scratch, "profile");
  fs.mkdirSync(profile, { recursive: true });
  const { done, problems } = copyChromium(dir, profile, parts);
  try {
    return { ...(await ownPage(profile)), done, problems };
  } catch (e) {
    // A copy Chromium can't open brings nothing over, and the app opens as it would without one.
    return { settings: [], images: [], done, problems: [...problems, `the old page can't be read (${reason(e)})`] };
  }
}

export async function readOldPage(dataDir: string, places: readonly OldPlace[]): Promise<OldRead | null> {
  const parts = partsLeft(dataDir);
  if (!parts.length) {
    dropScratch(dataDir);
    return null;
  }
  const place = places.find((p) => fs.existsSync(p.dir));
  if (!place) return { settings: [], images: [], done: parts, problems: [] };
  const scratch = freshScratch(dataDir);
  if (place.engine === "chromium") return readChromium(place.dir, scratch, parts);
  try {
    return readWebkit(openFile, place.dir, scratch, parts);
  } finally {
    dropScratch(dataDir);
  }
}
