import { CString, dlopen, FFIType, ptr, type Pointer } from "bun:ffi";

const SCHEMA = "chrome_libsecret_os_crypt_password_v2";
const DONT_MATCH_NAME = 2;

const SCHEMA_SIZE = 592;

const cstr = (s: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(`${s}\0`);

export function bunLibsecret(application: string): string | null {
  const libc = dlopen("libc.so.6", {
    dlopen: { args: [FFIType.cstring, FFIType.i32], returns: FFIType.ptr },
    dlsym: { args: [FFIType.ptr, FFIType.cstring], returns: FFIType.ptr },
  });
  const glib = libc.symbols.dlopen(cstr("libglib-2.0.so.0"), 2);
  const strHash = glib ? libc.symbols.dlsym(glib, cstr("g_str_hash")) : null;
  const strEqual = glib ? libc.symbols.dlsym(glib, cstr("g_str_equal")) : null;
  libc.close();
  if (!strHash || !strEqual) return null;
  const g = dlopen("libglib-2.0.so.0", {
    g_hash_table_new: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.ptr },
    g_hash_table_insert: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    g_hash_table_unref: { args: [FFIType.ptr], returns: FFIType.void },
  });
  const s = dlopen("libsecret-1.so.0", {
    secret_password_lookupv_sync: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.ptr },
    secret_password_free: { args: [FFIType.ptr], returns: FFIType.void },
  });
  const schemaName = cstr(SCHEMA);
  const attrName = cstr("application");
  const attrValue = cstr(application);
  const nameAt = SCHEMA_SIZE;
  const keyAt = nameAt + schemaName.length;
  const valueAt = keyAt + attrName.length;
  const arena = new Uint8Array(valueAt + attrValue.length);
  arena.set(schemaName, nameAt);
  arena.set(attrName, keyAt);
  arena.set(attrValue, valueAt);
  const base = ptr(arena);
  const at = (offset: number): Pointer => (base + offset) as Pointer;
  const fields = new DataView(arena.buffer);
  fields.setBigUint64(0, BigInt(at(nameAt)), true);
  fields.setInt32(8, DONT_MATCH_NAME, true);
  fields.setBigUint64(16, BigInt(at(keyAt)), true);
  fields.setInt32(24, 0, true);
  const table = g.symbols.g_hash_table_new(strHash, strEqual);
  try {
    if (!table) return null;
    g.symbols.g_hash_table_insert(table, at(keyAt), at(valueAt));
    const found = s.symbols.secret_password_lookupv_sync(arena, table, null, null);
    if (!found) return null;
    const value = new CString(found as Pointer).toString();
    s.symbols.secret_password_free(found);
    return value;
  } finally {
    if (table) g.symbols.g_hash_table_unref(table);
    s.close();
    g.close();
  }
}

const LIBC = process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6";

export function bunUnsetenv(name: string): void {
  const libc = dlopen(LIBC, { unsetenv: { args: [FFIType.ptr], returns: FFIType.i32 } });
  try {
    libc.symbols.unsetenv(new TextEncoder().encode(`${name}\0`));
  } finally {
    libc.close();
  }
}
