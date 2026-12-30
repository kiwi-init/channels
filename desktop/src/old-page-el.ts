import fs from "node:fs";
import path from "node:path";

import { BrowserWindow, session } from "electron";

import { IMAGES, type Carried } from "./old-page-carry.ts";
import { copyChromium, dropScratch, freshScratch, OLD_ORIGIN, partsLeft, PARTS, readWebkit, reason, type OldPlace, type OldRead, type Part } from "./old-page.ts";
import { openFile } from "./sqlite-node.ts";

const ORIGIN = `${OLD_ORIGIN.scheme}://${OLD_ORIGIN.host}/`;
const PATIENCE_MS = 10_000;

class Late extends Error {
  override name = "Late";
}

const SETTINGS = "Object.entries(localStorage)";

const IMAGE_ROWS = `(async () => {
  if (!(await indexedDB.databases()).some((d) => d.name === ${JSON.stringify(IMAGES.db)})) return [];
  const all = (r) => new Promise((ok, no) => {
    r.onsuccess = () => ok(r.result);
    r.onerror = () => no(new Error(r.error.name));
  });
  const db = await all(indexedDB.open(${JSON.stringify(IMAGES.db)}));
  if (!db.objectStoreNames.contains(${JSON.stringify(IMAGES.store)})) return [];
  const store = db.transaction(${JSON.stringify(IMAGES.store)}).objectStore(${JSON.stringify(IMAGES.store)});
  const [keys, values] = await Promise.all([all(store.getAllKeys()), all(store.getAll())]);
  return keys.map((k, i) => [String(k), values[i]]);
})()`;

async function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, no) => {
    timer = setTimeout(() => no(new Late("it took too long")), ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

async function readChromium(dir: string, scratch: string, parts: readonly Part[]): Promise<OldRead> {
  const profile = path.join(scratch, "profile");
  fs.mkdirSync(profile, { recursive: true });
  const read: OldRead = { settings: [], images: [], late: false, ...copyChromium(dir, profile, parts) };
  const ses = session.fromPath(profile, { cache: false });
  ses.protocol.handle(OLD_ORIGIN.scheme, () => new Response("<!doctype html>", { headers: { "content-type": "text/html" } }));
  const win = new BrowserWindow({ show: false, webPreferences: { session: ses, sandbox: true, contextIsolation: true, nodeIntegration: false } });
  const deadline = Date.now() + PATIENCE_MS;
  const left = (): number => Math.max(0, deadline - Date.now());
  const run = (script: string): Promise<unknown> => within(left(), win.webContents.executeJavaScript(script));
  const failed = (what: string, e: unknown, lost: readonly Part[]): void => {
    const late = e instanceof Late;
    if (late) {
      read.late = true;
      read.done = read.done.filter((p) => !lost.includes(p));
    }
    read.problems.push(`the old ${what} (${late ? "it took too long" : reason(e)})`);
  };
  const part = async (name: Part, take: () => Promise<void>): Promise<void> => {
    if (!parts.includes(name) || read.late) return;
    try {
      await take();
    } catch (e) {
      // A copy Chromium can't read brings nothing over, and the app opens as it would without one; one that was only slow is tried again at the next start.
      failed(`${name} can't be read`, e, PARTS.slice(PARTS.indexOf(name)));
    }
  };
  try {
    await within(left(), win.loadURL(ORIGIN));
    await part("settings", async () => void (read.settings = (await run(SETTINGS)) as Carried["settings"]));
    await part("images", async () => void (read.images = (await run(IMAGE_ROWS)) as Carried["images"]));
  } catch (e) {
    // Without a page there is nothing to ask; the app opens as it would without an older one.
    failed("page can't be opened", e, PARTS);
  } finally {
    win.destroy();
    void ses.clearStorageData().catch(() => {
      // Only this start's copy: what stays of it goes with its folder at the next start.
    });
  }
  return read;
}

export async function readOldPage(dataDir: string, places: readonly OldPlace[]): Promise<OldRead | null> {
  const parts = partsLeft(dataDir);
  if (!parts.length) {
    dropScratch(dataDir);
    return null;
  }
  const place = places.find((p) => fs.existsSync(p.dir));
  if (!place) return { settings: [], images: [], done: parts, late: false, problems: [] };
  const scratch = freshScratch(dataDir);
  if (place.engine === "chromium") return readChromium(place.dir, scratch, parts);
  try {
    return readWebkit(openFile, place.dir, scratch, parts);
  } finally {
    dropScratch(dataDir);
  }
}
