import type { Pointer } from "bun:ffi";
import fs from "node:fs";
import path from "node:path";

const APP_USER_MODEL = "9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3";
const PROPERTY_STORE = "886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99";
const SHELL_LINK_CLASS = "00021401-0000-0000-C000-000000000046";
const SHELL_LINK = "000214F9-0000-0000-C000-000000000046";
const PERSIST_FILE = "0000010B-0000-0000-C000-000000000046";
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
const LINK = { getPath: 3 };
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

async function shell() {
  const { CFunction, dlopen, ptr, read } = await import("bun:ffi");
  const ole32 = dlopen("ole32.dll", {
    CoInitializeEx: { args: ["ptr", "u32"], returns: "i32" },
    CoCreateInstance: { args: ["ptr", "ptr", "u32", "ptr", "ptr"], returns: "i32" },
    PropVariantClear: { args: ["ptr"], returns: "i32" },
  }).symbols;
  const shell32 = dlopen("shell32.dll", {
    SetCurrentProcessExplicitAppUserModelID: { args: ["ptr"], returns: "i32" },
    SHChangeNotify: { args: ["i32", "u32", "ptr", "ptr"], returns: "void" },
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

  const readText = (store: Pointer, key: Key): string | null => {
    const value = Buffer.alloc(VARIANT_BYTES);
    check(CFunction({ ptr: method(store, STORE.getValue), args: ["ptr", "ptr", "ptr"], returns: "i32" })(store, propertyKey(key), value), `to read ${key}`);
    let text: string | null = null;
    if (value.readUInt16LE(0) === VT_LPWSTR) {
      const from = pointerAt(ptr(value), POINTER_BYTES);
      text = "";
      for (let i = 0; i < LONGEST_TEXT && read.u16(from, i * 2) !== 0; i++) text += String.fromCharCode(read.u16(from, i * 2));
    }
    ole32.PropVariantClear(value);
    return text;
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
      save(): void {
        check(CFunction({ ptr: method(persisted, FILE.save), args: ["ptr", "ptr", "i32"], returns: "i32" })(persisted, null, 1), `to save ${file}`);
        shell32.SHChangeNotify(SHCNE_UPDATEITEM, SHCNF_PATHW, wide(file), null);
      },
      close: () => [store, persisted, link].forEach(release),
    };
  };
  return { check, objectFrom, openLink, readText, release, shell32, write };
}

export async function identifyWindow(win: Pointer, appId: string, name: string, launcher: string): Promise<void> {
  const { check, objectFrom, release, shell32, write } = await shell();
  check(shell32.SetCurrentProcessExplicitAppUserModelID(wide(appId)), `the taskbar identity ${appId}`);
  const store = objectFrom("the window's properties", (out) => shell32.SHGetPropertyStoreForWindow(win, guidBytes(PROPERTY_STORE), out));
  try {
    write(store, { relaunchCommand: `"${launcher}"`, relaunchIcon: `${launcher},0`, relaunchName: name, appId });
  } finally {
    release(store);
  }
}

export async function identifyShortcut(shortcut: string, appId: string, launcher: string): Promise<void> {
  if (!fs.existsSync(shortcut)) return;
  const { openLink, readText, write } = await shell();
  const link = openLink(shortcut);
  try {
    if (!samePath(link.target(), launcher) || readText(link.store, "appId") === appId) return;
    write(link.store, { appId });
    link.save();
  } finally {
    link.close();
  }
}
