import type { Pointer } from "bun:ffi";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const APP_USER_MODEL = "9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3";
const PROPERTY_STORE = "886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99";
const SHELL_LINK_CLASS = "00021401-0000-0000-C000-000000000046";
const SHELL_LINK = "000214F9-0000-0000-C000-000000000046";
const PERSIST_FILE = "0000010B-0000-0000-C000-000000000046";
const DESKTOP = "B4BFCC3A-DB2C-424C-B029-7FE99A87C641";
const TASKBAR_LIST_CLASS = "56FDF344-FD6D-11D0-958A-006097C9A090";
const TASKBAR_LIST = "56FDF342-FD6D-11D0-958A-006097C9A090";
const TASKBAR = { start: 3, addTab: 4, deleteTab: 5 };
const SHCNF_FLUSH = 0x1000;
export const probe = { flush: false };
const KEYS = {
  relaunchCommand: [APP_USER_MODEL, 2],
  relaunchIcon: [APP_USER_MODEL, 3],
  relaunchName: [APP_USER_MODEL, 4],
  appId: [APP_USER_MODEL, 5],
} as const;
type Key = keyof typeof KEYS;

const VT_LPWSTR = 31;
const VARIANT_BYTES = 24;
const POINTER_BYTES = 8;
const LONGEST_TEXT = 32_768;
const COINIT_APARTMENTTHREADED = 2;
const CLSCTX_INPROC_SERVER = 1;
const STGM_READWRITE = 2;
const SHCNE_UPDATEITEM = 0x2000;
const SHCNF_PATHW = 5;
const QUERY_INTERFACE = 0;
const RELEASE = 2;
const STORE = { getValue: 5, setValue: 6, commit: 7 };
const LINK = { getPath: 3, getIconLocation: 16, setIconLocation: 17 };
const HASH_LETTERS = 12;
const KEPT_NAME = /^channels-[0-9a-f]{12}\.ico$/i;
const FILE = { load: 5, save: 6 };

const wide = (text: string): Buffer => Buffer.from(`${text}\0`, "utf16le");

function guidBytes(guid: string): Buffer {
  const b = Buffer.from(guid.replaceAll("-", ""), "hex");
  b.subarray(0, 4).reverse();
  b.subarray(4, 6).reverse();
  b.subarray(6, 8).reverse();
  return b;
}

export function propertyKey(key: Key): Buffer {
  const [set, id] = KEYS[key];
  const number = Buffer.alloc(4);
  number.writeUInt32LE(id);
  return Buffer.concat([guidBytes(set), number]);
}

export const startMenuShortcut = (appData: string, name: string): string => path.win32.join(appData, "Microsoft", "Windows", "Start Menu", "Programs", `${name}.lnk`);

export const samePath = (a: string, b: string): boolean => path.win32.resolve(a).toLowerCase() === path.win32.resolve(b).toLowerCase();

export const pinnedFolder = (appData: string): string => path.win32.join(appData, "Microsoft", "Internet Explorer", "Quick Launch", "User Pinned", "TaskBar");

export function keptIcon(bundled: string, dir: string): string {
  const bytes = fs.readFileSync(bundled);
  const kept = path.join(dir, `channels-${createHash("sha256").update(bytes).digest("hex").slice(0, HASH_LETTERS)}.ico`);
  if (fs.existsSync(kept)) return kept;
  fs.mkdirSync(dir, { recursive: true });
  const partial = `${kept}.part`;
  fs.writeFileSync(partial, bytes);
  try {
    fs.renameSync(partial, kept);
  } catch (err) {
    // another Channels starting at the same moment put the same file there first
    if (!fs.existsSync(kept)) throw err;
  }
  return kept;
}

export function oursToChange(current: string, launcher: string, bundled: string, dir: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!current) return true;
  const file = current.replace(/%([^%]+)%/g, (whole, name: string) => env[name] ?? whole);
  if (samePath(file, launcher) || samePath(file, bundled)) return true;
  return samePath(path.win32.dirname(file), dir) && KEPT_NAME.test(path.win32.basename(file));
}

async function shell() {
  const { CFunction, dlopen, ptr, read } = await import("bun:ffi");
  const ole32 = dlopen("ole32.dll", {
    CoInitializeEx: { args: ["ptr", "u32"], returns: "i32" },
    CoCreateInstance: { args: ["ptr", "ptr", "u32", "ptr", "ptr"], returns: "i32" },
    CoTaskMemFree: { args: ["ptr"], returns: "void" },
    PropVariantClear: { args: ["ptr"], returns: "i32" },
  }).symbols;
  const shell32 = dlopen("shell32.dll", {
    SetCurrentProcessExplicitAppUserModelID: { args: ["ptr"], returns: "i32" },
    SHChangeNotify: { args: ["i32", "u32", "ptr", "ptr"], returns: "void" },
    SHGetKnownFolderPath: { args: ["ptr", "u32", "ptr", "ptr"], returns: "i32" },
    SHGetPropertyStoreForWindow: { args: ["ptr", "ptr", "ptr"], returns: "i32" },
  }).symbols;
  ole32.CoInitializeEx(null, COINIT_APARTMENTTHREADED);

  const check = (result: number, what: string): void => {
    if (result < 0) throw new Error(`Windows refused ${what}: 0x${(result >>> 0).toString(16)}`);
  };

  const pointerAt = (from: Pointer, offset: number): Pointer => {
    const found = read.ptr(from, offset) as Pointer;
    if (!found) throw new Error("Windows answered with an empty pointer");
    return found;
  };

  const method = (object: Pointer, slot: number): Pointer => pointerAt(pointerAt(object, 0), slot * POINTER_BYTES);

  const objectFrom = (what: string, ask: (out: Buffer) => number): Pointer => {
    const out = Buffer.alloc(POINTER_BYTES);
    check(ask(out), what);
    return pointerAt(ptr(out), 0);
  };

  const release = (object: Pointer): void => void CFunction({ ptr: method(object, RELEASE), args: ["ptr"], returns: "u32" })(object);

  const as = (object: Pointer, interfaceId: string): Pointer =>
    objectFrom(`the interface ${interfaceId}`, (out) => CFunction({ ptr: method(object, QUERY_INTERFACE), args: ["ptr", "ptr", "ptr"], returns: "i32" })(object, guidBytes(interfaceId), out));

  const textAt = (from: Pointer): string => {
    let text = "";
    for (let i = 0; i < LONGEST_TEXT && read.u16(from, i * 2) !== 0; i++) text += String.fromCharCode(read.u16(from, i * 2));
    return text;
  };

  const readText = (store: Pointer, key: Key): string | null => {
    const value = Buffer.alloc(VARIANT_BYTES);
    check(CFunction({ ptr: method(store, STORE.getValue), args: ["ptr", "ptr", "ptr"], returns: "i32" })(store, propertyKey(key), value), `to read ${key}`);
    const text = value.readUInt16LE(0) === VT_LPWSTR ? textAt(pointerAt(ptr(value), POINTER_BYTES)) : null;
    ole32.PropVariantClear(value);
    return text;
  };

  const desktop = (): string => {
    const held = objectFrom("the desktop's folder", (out) => shell32.SHGetKnownFolderPath(guidBytes(DESKTOP), 0, null, out));
    const folder = textAt(held);
    ole32.CoTaskMemFree(held);
    return folder;
  };

  const write = (store: Pointer, values: Partial<Record<Key, string>>): void => {
    const setValue = CFunction({ ptr: method(store, STORE.setValue), args: ["ptr", "ptr", "ptr"], returns: "i32" });
    for (const key of Object.keys(KEYS) as Key[]) {
      const text = values[key];
      if (text === undefined) continue;
      const held = wide(text);
      const value = Buffer.alloc(VARIANT_BYTES);
      value.writeUInt16LE(VT_LPWSTR, 0);
      value.writeBigUInt64LE(BigInt(ptr(held)), POINTER_BYTES);
      const result = setValue(store, propertyKey(key), value);
      check(result, `to set ${key} in ${held.length} bytes`);
    }
    check(CFunction({ ptr: method(store, STORE.commit), args: ["ptr"], returns: "i32" })(store), "to keep the properties");
  };

  const openLink = (file: string) => {
    const link = objectFrom("a shortcut object", (out) => ole32.CoCreateInstance(guidBytes(SHELL_LINK_CLASS), null, CLSCTX_INPROC_SERVER, guidBytes(SHELL_LINK), out));
    const persisted = as(link, PERSIST_FILE);
    const store = as(link, PROPERTY_STORE);
    check(CFunction({ ptr: method(persisted, FILE.load), args: ["ptr", "ptr", "u32"], returns: "i32" })(persisted, wide(file), STGM_READWRITE), `to open ${file}`);
    return {
      store,
      target(): string {
        const text = Buffer.alloc(LONGEST_TEXT * 2);
        check(CFunction({ ptr: method(link, LINK.getPath), args: ["ptr", "ptr", "i32", "ptr", "u32"], returns: "i32" })(link, text, LONGEST_TEXT, null, 0), `to read what ${file} opens`);
        return text.toString("utf16le").split("\0", 1)[0] ?? "";
      },
      icon(): string {
        const text = Buffer.alloc(LONGEST_TEXT * 2);
        check(CFunction({ ptr: method(link, LINK.getIconLocation), args: ["ptr", "ptr", "i32", "ptr"], returns: "i32" })(link, text, LONGEST_TEXT, Buffer.alloc(4)), `to read the icon of ${file}`);
        return text.toString("utf16le").split("\0", 1)[0] ?? "";
      },
      setIcon(icon: string): void {
        check(CFunction({ ptr: method(link, LINK.setIconLocation), args: ["ptr", "ptr", "i32"], returns: "i32" })(link, wide(icon), 0), `to give ${file} the icon ${icon}`);
      },
      save(): void {
        check(CFunction({ ptr: method(persisted, FILE.save), args: ["ptr", "ptr", "i32"], returns: "i32" })(persisted, null, 1), `to save ${file}`);
        shell32.SHChangeNotify(SHCNE_UPDATEITEM, probe.flush ? SHCNF_PATHW | SHCNF_FLUSH : SHCNF_PATHW, wide(file), null);
      },
      close: () => [store, persisted, link].forEach(release),
    };
  };
  const taskbarList = () => {
    const list = objectFrom("the taskbar's list", (out) => ole32.CoCreateInstance(guidBytes(TASKBAR_LIST_CLASS), null, CLSCTX_INPROC_SERVER, guidBytes(TASKBAR_LIST), out));
    check(CFunction({ ptr: method(list, TASKBAR.start), args: ["ptr"], returns: "i32" })(list), "to start the taskbar's list");
    return {
      remove: (win: Pointer): void => check(CFunction({ ptr: method(list, TASKBAR.deleteTab), args: ["ptr", "ptr"], returns: "i32" })(list, win), "to take the window off the taskbar"),
      add: (win: Pointer): void => check(CFunction({ ptr: method(list, TASKBAR.addTab), args: ["ptr", "ptr"], returns: "i32" })(list, win), "to put the window back on the taskbar"),
      close: () => release(list),
    };
  };
  return { check, desktop, objectFrom, openLink, readText, release, shell32, taskbarList, write };
}

export async function putBackOnTaskbar(win: Pointer): Promise<void> {
  const { taskbarList } = await shell();
  const list = taskbarList();
  try {
    list.remove(win);
    await Bun.sleep(300);
    list.add(win);
  } finally {
    list.close();
  }
}

export async function identifyAgain(win: Pointer, appId: string): Promise<void> {
  const { objectFrom, release, shell32, write } = await shell();
  const store = objectFrom("the window's properties", (out) => shell32.SHGetPropertyStoreForWindow(win, guidBytes(PROPERTY_STORE), out));
  try {
    write(store, { appId: `${appId}.moving` });
    await Bun.sleep(300);
    write(store, { appId });
  } finally {
    release(store);
  }
}

export async function identifyWindow(win: Pointer, appId: string, name: string, launcher: string, icon: string): Promise<void> {
  const { check, objectFrom, release, shell32, write } = await shell();
  check(shell32.SetCurrentProcessExplicitAppUserModelID(wide(appId)), `the taskbar identity ${appId}`);
  const store = objectFrom("the window's properties", (out) => shell32.SHGetPropertyStoreForWindow(win, guidBytes(PROPERTY_STORE), out));
  try {
    write(store, { relaunchCommand: `"${launcher}"`, relaunchIcon: `${icon},0`, relaunchName: name, appId });
  } finally {
    release(store);
  }
}

export async function shortcutsOf(appData: string, name: string): Promise<string[]> {
  const { desktop } = await shell();
  const pinned = pinnedFolder(appData);
  const held = fs.existsSync(pinned) ? fs.readdirSync(pinned).filter((file) => file.toLowerCase().endsWith(".lnk")) : [];
  return [startMenuShortcut(appData, name), path.win32.join(desktop(), `${name}.lnk`), ...held.map((file) => path.win32.join(pinned, file))];
}

export async function identifyShortcut(shortcut: string, appId: string, launcher: string, icon: string, bundled: string): Promise<void> {
  if (!fs.existsSync(shortcut)) return;
  const { openLink, readText, write } = await shell();
  const link = openLink(shortcut);
  try {
    if (!samePath(link.target(), launcher)) return;
    const named = readText(link.store, "appId") === appId;
    const has = link.icon();
    const drawn = samePath(has, icon) || !oursToChange(has, launcher, bundled, path.win32.dirname(icon));
    if (named && drawn) return;
    if (!named) write(link.store, { appId });
    if (!drawn) link.setIcon(icon);
    link.save();
  } finally {
    link.close();
  }
}
