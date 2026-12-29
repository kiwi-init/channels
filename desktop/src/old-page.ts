import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { IMAGES, type Carried } from "./old-page-carry.ts";
import type { Db } from "./sqlite.ts";
import { webkitValue } from "./webkit-value.ts";

export type Part = "settings" | "images";

export interface OldPlace {
  engine: "webkit" | "chromium";
  dir: string;
}

export interface OldRead extends Carried {
  done: Part[];
  late: boolean;
  problems: string[];
}

export const PARTS: readonly Part[] = ["settings", "images"];
export const OLD_ORIGIN = { scheme: "views", host: "internal" } as const;
const ORIGIN_NAME = `${OLD_ORIGIN.scheme}_${OLD_ORIGIN.host}_0`;

const PARTITION = "default";
const MARK = "old-page.json";
const SCRATCH = "old-page";
const DEEPEST = 8;
const MOST_TRIES = 3;
const OLDER_SETTINGS = `${ORIGIN_NAME}.localstorage`;
const BUSY = new Set(["EBUSY", "EPERM", "EACCES", "ETXTBSY"]);

const codeOf = (e: unknown): string => (e instanceof Error && "code" in e && typeof e.code === "string" ? e.code : "");
const isBusy = (e: unknown): boolean => BUSY.has(codeOf(e)) || (e instanceof Error && /database is locked/.test(e.message));
export const reason = (e: unknown): string => codeOf(e) || (e instanceof Error ? e.name : "unknown error");

const macStore = (): string => {
  const h = crypto.createHash("sha256").update(PARTITION).digest("hex");
  return [h.slice(0, 8), h.slice(8, 12), h.slice(12, 16), h.slice(16, 20), h.slice(20, 32)].join("-");
};

export function oldPlaces(identifier: string, channel: string, platform: NodeJS.Platform = process.platform, home: string = os.homedir(), env: NodeJS.ProcessEnv = process.env): OldPlace[] {
  if (platform === "darwin") {
    const root = path.join(home, "Library", "WebKit", identifier);
    return [path.join(root, "WebsiteDataStore", macStore()), path.join(root, "WebsiteData", "Default")].map((dir) => ({ engine: "webkit", dir }));
  }
  if (platform === "win32") {
    const root = env["LOCALAPPDATA"] ?? path.join(home, "AppData", "Local");
    return [{ engine: "chromium", dir: path.join(root, identifier, channel, "WebView2", "Partitions", PARTITION, "EBWebView", "Default") }];
  }
  return [{ engine: "webkit", dir: path.join(home, ".local", "share", identifier, channel, "WebKit", "Partitions", PARTITION) }];
}

export const oldPlaceAt = (dir: string): OldPlace => ({ engine: fs.existsSync(path.join(dir, "Local Storage")) ? "chromium" : "webkit", dir });

function markIn(dataDir: string): { done: Part[]; tries: number } {
  try {
    const mark: unknown = JSON.parse(fs.readFileSync(path.join(dataDir, MARK), "utf8"));
    if (!mark || typeof mark !== "object") return { done: [], tries: 0 };
    const done = "done" in mark && Array.isArray(mark.done) ? mark.done : [];
    return { done: PARTS.filter((p) => done.includes(p)), tries: "tries" in mark && typeof mark.tries === "number" ? mark.tries : 0 };
  } catch {
    // No mark yet, or one that doesn't read: nothing is known to have come over.
    return { done: [], tries: 0 };
  }
}

export function partsLeft(dataDir: string): Part[] {
  const { done } = markIn(dataDir);
  return PARTS.filter((p) => !done.includes(p));
}

export function markStart(dataDir: string, { done, again }: { done: readonly Part[]; again: boolean }): void {
  const was = markIn(dataDir);
  const tries = was.tries + (again ? 1 : 0);
  const now = PARTS.filter((p) => was.done.includes(p) || done.includes(p) || tries >= MOST_TRIES);
  const file = path.join(dataDir, MARK);
  fs.writeFileSync(`${file}.new`, `${JSON.stringify({ done: now, ...(tries ? { tries } : {}) })}\n`, { mode: 0o600 });
  fs.renameSync(`${file}.new`, file);
}

export function freshScratch(dataDir: string): string {
  const dir = path.join(dataDir, SCRATCH);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export const dropScratch = (dataDir: string): void => fs.rmSync(path.join(dataDir, SCRATCH), { recursive: true, force: true });

function filesNamed(dir: string, names: readonly string[], depth = DEEPEST): string[] {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  return entries.flatMap((e) => {
    const at = path.join(dir, e.name);
    if (e.isDirectory()) return depth > 0 ? filesNamed(at, names, depth - 1) : [];
    return e.isFile() && names.includes(e.name) ? [at] : [];
  });
}

function fromOurPage(file: string, root: string): boolean {
  if (
    path
      .relative(root, file)
      .split(path.sep)
      .some((part) => part === ORIGIN_NAME || part === OLDER_SETTINGS)
  )
    return true;
  for (let dir = path.dirname(file); dir.startsWith(root); dir = path.dirname(dir)) {
    const origin = path.join(dir, "origin");
    if (!fs.existsSync(origin)) continue;
    const text = fs.readFileSync(origin, "latin1");
    return text.includes(OLD_ORIGIN.scheme) && text.includes(OLD_ORIGIN.host);
  }
  return false;
}

export type OpenFile = (file: string) => Db;

function onCopy<T>(open: OpenFile, file: string, scratch: string, read: (db: Db) => T): T {
  const dir = fs.mkdtempSync(path.join(scratch, "db-"));
  const copy = path.join(dir, "copy.sqlite3");
  try {
    fs.copyFileSync(file, copy);
    if (fs.existsSync(`${file}-wal`)) fs.copyFileSync(`${file}-wal`, `${copy}-wal`);
    const db = open(copy);
    try {
      return read(db);
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const textOf = (value: Uint8Array | string): string => (typeof value === "string" ? value : Buffer.from(value).toString("utf16le"));

const settingsIn = (db: Db): [string, string][] =>
  db
    .prepare("SELECT key, value FROM ItemTable")
    .all<{ key: string; value: Uint8Array | string }>()
    .map(({ key, value }) => [key, textOf(value)]);

const KEY_HEAD = 6;
const STRING_KEY = 0x60;

function keyText(raw: Uint8Array): string | null {
  const b = Buffer.from(raw);
  return b.length >= KEY_HEAD && b[0] === 0 && b[1] === STRING_KEY ? b.subarray(KEY_HEAD, KEY_HEAD + b.readUInt32LE(2) * 2).toString("utf16le") : null;
}

function imagesIn(db: Db): { rows: [string, unknown][]; unread: number } {
  const named = db.prepare("SELECT value FROM IDBDatabaseInfo WHERE key = 'DatabaseName'").get<{ value: Uint8Array | string }>();
  if (!named || textOf(named.value) !== IMAGES.db) return { rows: [], unread: 0 };
  const kept = db
    .prepare("SELECT CAST(r.key AS BLOB) AS key, CAST(r.value AS BLOB) AS value FROM Records r JOIN ObjectStoreInfo s ON s.id = r.objectStoreID WHERE s.name = ?")
    .all<{ key: Uint8Array; value: Uint8Array }>(IMAGES.store);
  const rows: [string, unknown][] = [];
  let unread = 0;
  for (const { key, value } of kept) {
    try {
      const name = keyText(key);
      if (name === null) unread++;
      else rows.push([name, webkitValue(value)]);
    } catch {
      // One draft's images that don't read leave the others to come over; the log counts it.
      unread++;
    }
  }
  return { rows, unread };
}

export function readWebkit(open: OpenFile, dir: string, scratch: string, parts: readonly Part[]): OldRead {
  const read: OldRead = { settings: [], images: [], done: [], late: false, problems: [] };
  const part = (name: Part, files: readonly string[], take: (db: Db) => void): void => {
    if (!parts.includes(name)) return;
    let busy = false;
    try {
      for (const f of filesNamed(dir, files)) if (fromOurPage(f, dir)) onCopy(open, f, scratch, take);
    } catch (e) {
      // A store that doesn't read never stops the app: a locked one is tried again at the next start, a damaged one is left alone.
      busy = isBusy(e);
      read.problems.push(`the old ${name} ${busy ? "are locked, so the next start tries again" : "can't be read"} (${reason(e)})`);
    }
    if (!busy) read.done.push(name);
  };
  part("settings", ["localstorage.sqlite3", OLDER_SETTINGS], (db) => void read.settings.push(...settingsIn(db)));
  part("images", ["IndexedDB.sqlite3"], (db) => {
    const { rows, unread } = imagesIn(db);
    read.images.push(...rows);
    if (unread) read.problems.push(`the images of ${unread} old drafts can't be read`);
  });
  return read;
}

const CHROMIUM_IMAGES = ["leveldb", "blob"].map((kind) => path.join("IndexedDB", `${ORIGIN_NAME}.indexeddb.${kind}`));
const CHROMIUM_PARTS: Record<Part, readonly string[]> = { settings: ["Local Storage"], images: CHROMIUM_IMAGES };

export function copyChromium(dir: string, to: string, parts: readonly Part[]): Pick<OldRead, "done" | "problems"> {
  const got: Pick<OldRead, "done" | "problems"> = { done: [], problems: [] };
  for (const name of parts) {
    try {
      for (const rel of CHROMIUM_PARTS[name]) {
        const from = path.join(dir, rel);
        if (fs.existsSync(from)) fs.cpSync(from, path.join(to, rel), { recursive: true, filter: (f) => path.basename(f) !== "LOCK" });
      }
      got.done.push(name);
    } catch (e) {
      // A copy that fails never stops the app: what's left of it goes, and a locked store is tried again at the next start.
      for (const rel of CHROMIUM_PARTS[name]) fs.rmSync(path.join(to, rel), { recursive: true, force: true });
      const busy = isBusy(e);
      if (!busy) got.done.push(name);
      got.problems.push(`the old ${name} ${busy ? "are locked, so the next start tries again" : "can't be copied"} (${reason(e)})`);
    }
  }
  return got;
}
