import type { Pointer } from "bun:ffi";
import fs from "node:fs";
import path from "node:path";

const APP_USER_MODEL = "9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3";
const SHELL_LINK = "B9B4B3FC-2B51-4A42-B5D8-324146AFCF25";
const PROPERTY_STORE = "886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99";
const KEYS = {
  relaunchCommand: [APP_USER_MODEL, 2],
  relaunchIcon: [APP_USER_MODEL, 3],
  relaunchName: [APP_USER_MODEL, 4],
  appId: [APP_USER_MODEL, 5],
  linkTarget: [SHELL_LINK, 2],
} as const;
type Key = keyof typeof KEYS;

const VT_LPWSTR = 31;
const VARIANT_BYTES = 24;
const POINTER_BYTES = 8;
const LONGEST_TEXT = 32_768;
const COINIT_APARTMENTTHREADED = 2;
const GPS_READWRITE = 2;
const SHCNE_UPDATEITEM = 0x2000;
const SHCNF_PATHW = 5;
const SLOT = { release: 2, getValue: 5, setValue: 6, commit: 7 };

const wide = (text: string): Buffer => Buffer.from(`${text}\0`, "utf16le");

export function guidBytes(guid: string): Buffer {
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

interface Properties {
  get(key: Key): string | null;
  set(values: Partial<Record<Key, string>>): void;
  release(): void;
}

async function shell() {
  const { CFunction, dlopen, ptr, read } = await import("bun:ffi");
  const ole32 = dlopen("ole32.dll", {
    CoInitializeEx: { args: ["ptr", "u32"], returns: "i32" },
    PropVariantClear: { args: ["ptr"], returns: "i32" },
  }).symbols;
  const shell32 = dlopen("shell32.dll", {
    SetCurrentProcessExplicitAppUserModelID: { args: ["ptr"], returns: "i32" },
    SHChangeNotify: { args: ["i32", "u32", "ptr", "ptr"], returns: "void" },
    SHGetPropertyStoreForWindow: { args: ["ptr", "ptr", "ptr"], returns: "i32" },
    SHGetPropertyStoreFromParsingName: { args: ["ptr", "ptr", "u32", "ptr", "ptr"], returns: "i32" },
  }).symbols;
  ole32.CoInitializeEx(null, COINIT_APARTMENTTHREADED);

  const check = (result: number, what: string): void => {
    if (result < 0) throw new Error(`Windows refused ${what}: 0x${(result >>> 0).toString(16)}`);
  };

  const pointerAt = (from: Pointer, offset: number): Pointer => {
    const found = read.ptr(from, offset) as Pointer;
    if (!found) throw new Error("Windows answered with an empty property store");
    return found;
  };

  const textAt = (from: Pointer): string => {
    let text = "";
    for (let i = 0; i < LONGEST_TEXT; i++) {
      const unit = read.u16(from, i * 2);
      if (unit === 0) break;
      text += String.fromCharCode(unit);
    }
    return text;
  };

  const open = (what: string, ask: (interfaceId: Buffer, out: Buffer) => number): Properties => {
    const out = Buffer.alloc(POINTER_BYTES);
    check(ask(guidBytes(PROPERTY_STORE), out), `the properties of ${what}`);
    const store = pointerAt(ptr(out), 0);
    const method = (slot: number): Pointer => pointerAt(pointerAt(store, 0), slot * POINTER_BYTES);
    const getValue = CFunction({ ptr: method(SLOT.getValue), args: ["ptr", "ptr", "ptr"], returns: "i32" });
    const setValue = CFunction({ ptr: method(SLOT.setValue), args: ["ptr", "ptr", "ptr"], returns: "i32" });
    const commit = CFunction({ ptr: method(SLOT.commit), args: ["ptr"], returns: "i32" });
    const release = CFunction({ ptr: method(SLOT.release), args: ["ptr"], returns: "u32" });
    return {
      get(key) {
        const value = Buffer.alloc(VARIANT_BYTES);
        check(getValue(store, propertyKey(key), value), `to read ${key} of ${what}`);
        const text = value.readUInt16LE(0) === VT_LPWSTR ? textAt(pointerAt(ptr(value), POINTER_BYTES)) : null;
        ole32.PropVariantClear(value);
        return text;
      },
      set(values) {
        for (const key of Object.keys(KEYS) as Key[]) {
          const text = values[key];
          if (text === undefined) continue;
          const held = wide(text);
          const value = Buffer.alloc(VARIANT_BYTES);
          value.writeUInt16LE(VT_LPWSTR, 0);
          value.writeBigUInt64LE(BigInt(ptr(held)), POINTER_BYTES);
          check(setValue(store, propertyKey(key), value), `to set ${key} of ${what}`);
        }
        check(commit(store), `to keep the properties of ${what}`);
      },
      release: () => void release(store),
    };
  };
  return { check, open, shell32 };
}

export async function identifyWindow(win: Pointer, appId: string, name: string, launcher: string): Promise<void> {
  const { check, open, shell32 } = await shell();
  check(shell32.SetCurrentProcessExplicitAppUserModelID(wide(appId)), `the taskbar identity ${appId}`);
  const properties = open("the window", (interfaceId, out) => shell32.SHGetPropertyStoreForWindow(win, interfaceId, out));
  try {
    properties.set({ relaunchCommand: `"${launcher}"`, relaunchIcon: `${launcher},0`, relaunchName: name, appId });
  } finally {
    properties.release();
  }
}

export async function identifyShortcut(shortcut: string, appId: string, launcher: string): Promise<void> {
  if (!fs.existsSync(shortcut)) return;
  const { open, shell32 } = await shell();
  const file = wide(shortcut);
  const properties = open(shortcut, (interfaceId, out) => shell32.SHGetPropertyStoreFromParsingName(file, null, GPS_READWRITE, interfaceId, out));
  try {
    const target = properties.get("linkTarget");
    if (!target || !samePath(target, launcher) || properties.get("appId") === appId) return;
    properties.set({ appId });
  } finally {
    properties.release();
  }
  shell32.SHChangeNotify(SHCNE_UPDATEITEM, SHCNF_PATHW, file, null);
}
