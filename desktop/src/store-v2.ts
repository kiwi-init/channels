import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { writePrivate } from "./guard.ts";
import type { LegacyRead } from "./legacy-store.ts";
import type { KeyringSays, Secrets } from "./secrets.ts";

export const STORE_FILE = "kiwi-store-v2.bin";

const MAGIC = Buffer.from("kiwi-store/2\n", "latin1");
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;

export interface StoreKey {
  get(): Promise<string | null>;
  keyring?(): Promise<KeyringSays>;
  set(value: string): Promise<void>;
  drop(): Promise<void>;
  finished(): Promise<boolean>;
  finish(key: string): Promise<void>;
}

export const readyMark = (key: string): string => createHash("sha256").update(key, "utf8").digest("hex");

export const keychainKey = (service: string = "Channels", name: string = "store-key", secrets: Secrets = Bun.secrets): StoreKey => {
  const ready = `${name}-ready`;
  const held = async (item: string): Promise<string | null> => (await secrets.get({ service, name: item })) || null;
  let made: string | null = null;
  return {
    get: () => secrets.get({ service, name }),
    set: async (value) => {
      await secrets.set({ service, name, value });
      made = value;
    },
    drop: async () => {
      if (made === null || (await held(name)) !== made) throw new Error("Channels takes back only a store key it made in this run, while the keychain still holds it");
      if ((await held(ready)) === readyMark(made)) throw new Error("the store key is marked ready, so Channels keeps it");
      await secrets.delete({ service, name });
      made = null;
    },
    finished: async () => {
      const key = await held(name);
      return key !== null && (await held(ready)) === readyMark(key);
    },
    finish: async (key) => {
      const now = await held(name);
      if (now === null) throw new Error("there's no store key to mark ready");
      if (now !== key) throw new Error("the keychain's store key isn't the one Channels sealed its store under");
      await secrets.set({ service, name: ready, value: readyMark(key) });
    },
  };
};

export type OpenStore =
  | { kind: "open"; json: Record<string, unknown> | null; sealed: boolean; noKeychain: string | null; unmarked: string | null; imported: string | null; file: string; save: (json: string) => void }
  | { kind: "unreadable"; why: string; file: string; cause: Refusal; ways?: Ways };

export type Way = "previous" | "legacy" | "fresh";

export interface Ways {
  previous: number | null;
  legacy: string | null;
  take: (way: Way) => Promise<string | null>;
}

export type Refusal = "keychain" | "locked" | "silent" | "library" | "keyless" | "deleted" | "legacy" | "legacy-keyless" | "legacy-plain" | "save" | "copy";

export interface StoreOptions {
  dir: string;
  key: StoreKey;
  legacy: () => Promise<LegacyRead>;
  legacyAt?: () => string | null;
  platform?: NodeJS.Platform;
}

type Lookup = { kind: "key"; key: Buffer } | { kind: "none" } | { kind: "locked" } | { kind: "silent" | "library" | "useless" | "failed"; why: string };

type Copy = { kind: "none" } | { kind: "ok"; json: Record<string, unknown>; sealed: boolean } | { kind: "unreadable"; why: string };

const reason = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export const isSealed = (raw: Uint8Array): boolean => raw.length >= MAGIC.length && MAGIC.equals(raw.subarray(0, MAGIC.length));

export function seal(json: string, key: Buffer): Buffer {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(MAGIC);
  const body = Buffer.concat([cipher.update(json, "utf8"), cipher.final()]);
  return Buffer.concat([MAGIC, iv, body, cipher.getAuthTag()]);
}

export function unseal(raw: Buffer, key: Buffer): string {
  if (!isSealed(raw) || raw.length < MAGIC.length + IV_BYTES + TAG_BYTES) throw new Error("not a sealed store");
  const iv = raw.subarray(MAGIC.length, MAGIC.length + IV_BYTES);
  const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
  decipher.setAAD(MAGIC);
  decipher.setAuthTag(raw.subarray(raw.length - TAG_BYTES));
  const plain = Buffer.concat([decipher.update(raw.subarray(MAGIC.length + IV_BYTES, raw.length - TAG_BYTES)), decipher.final()]);
  return new TextDecoder("utf-8", { fatal: true }).decode(plain);
}

function keyIn(value: string): Buffer | null {
  const key = Buffer.from(value, "base64");
  return key.length === KEY_BYTES && key.toString("base64") === value ? key : null;
}

async function lookup(source: StoreKey): Promise<Lookup> {
  let value: string | null;
  try {
    value = await source.get();
    if (value !== null && !keyIn(value)) value = await source.get();
  } catch (e) {
    return { kind: "failed", why: reason(e) };
  }
  if (value === null) {
    const says = await source.keyring?.();
    if (!says || says.kind === "not-held") return { kind: "none" };
    return "why" in says ? { kind: says.kind === "no-library" ? "library" : "silent", why: says.why } : { kind: "locked" };
  }
  const key = keyIn(value);
  return key ? { kind: "key", key } : { kind: "useless", why: value ? "the key it holds isn't 32 bytes in base64" : "its item for the store key is empty" };
}

const unasked = (says: KeyringSays): "silent" | "library" | "locked" => (says.kind === "no-library" ? "library" : says.kind === "no-answer" || says.kind === "no-keyring" ? "silent" : "locked");

async function create(source: StoreKey): Promise<Lookup> {
  const key = randomBytes(KEY_BYTES);
  try {
    await source.set(key.toString("base64"));
  } catch (e) {
    return { kind: "failed", why: reason(e) };
  }
  return { kind: "key", key };
}

function bytes(file: string): Buffer | null {
  try {
    return fs.readFileSync(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

function sealedCopyIn(dir: string): string | null {
  const copies = fs.existsSync(dir)
    ? fs
        .readdirSync(dir)
        .filter((name) => name.startsWith(STORE_FILE))
        .sort()
    : [];
  return copies.map((name) => path.join(dir, name)).find((copy) => isSealed(bytes(copy) ?? Buffer.alloc(0))) ?? null;
}

function storeObject(text: string): Record<string, unknown> {
  const v: unknown = JSON.parse(text);
  if (!isRecord(v)) throw new Error("not a store");
  return v;
}

function readCopy(raw: Buffer | null, key: Buffer | null, plainOk: boolean): Copy {
  if (raw === null) return { kind: "none" };
  try {
    if (isSealed(raw)) return key ? { kind: "ok", json: storeObject(unseal(raw, key)), sealed: true } : { kind: "unreadable", why: "it's sealed, and Channels has no key for it" };
    if (!plainOk) return { kind: "unreadable", why: "a copy in plain text where Channels keeps its store sealed" };
    return { kind: "ok", json: storeObject(new TextDecoder("utf-8", { fatal: true }).decode(raw)), sealed: false };
  } catch (e) {
    return { kind: "unreadable", why: reason(e) };
  }
}

async function markFinished(key: StoreKey, sealed: Buffer): Promise<string | null> {
  try {
    if (!(await key.finished())) await key.finish(sealed.toString("base64"));
    return null;
  } catch (e) {
    return reason(e);
  }
}

async function dropMade(key: StoreKey): Promise<void> {
  try {
    await key.drop();
  } catch {
    // A key that can't be taken back stays unmarked, and an unmarked key with both copies gone is a first run, so the next start carries on with it.
  }
}

export async function openStore({ dir, key, legacy, legacyAt = () => null, platform = process.platform }: StoreOptions): Promise<OpenStore> {
  const file = path.join(dir, STORE_FILE);
  const backup = `${file}.bak`;
  const previous = `${file}.prev`;
  const refuse = (why: string, cause: Refusal, at: string = file): OpenStore => ({ kind: "unreadable", why, file: at, cause });
  const keychainWhy = (why: string): string => `the system keychain didn't give Channels its store key: ${why}`;
  const saver =
    (k: Buffer | null) =>
    (json: string): void => {
      const raw = k ? seal(json, k) : Buffer.from(json, "utf8");
      const now = bytes(file);
      const held = readCopy(now, k, k === null);
      if (now !== null && held.kind === "ok" && Object.keys(held.json).length > 0 && JSON.stringify(held.json) !== json) writePrivate(previous, now, platform);
      writePrivate(backup, raw, platform);
      writePrivate(file, raw, platform);
    };
  const sealPrevious = (k: Buffer): void => {
    const raw = bytes(previous);
    if (raw === null || isSealed(raw)) return;
    const prev = readCopy(raw, null, true);
    if (prev.kind === "ok") writePrivate(previous, seal(JSON.stringify(prev.json), k), platform);
    else fs.rmSync(previous, { force: true });
  };
  const open = (json: Record<string, unknown> | null, imported: string | null, k: Buffer | null, noKeychain: string | null, unmarked: string | null): OpenStore => ({
    kind: "open",
    json,
    sealed: k !== null,
    noKeychain,
    unmarked,
    imported,
    file,
    save: saver(k),
  });
  const clear = (): void => {
    fs.rmSync(file, { force: true });
    fs.rmSync(backup, { force: true });
  };
  const saveNew = (json: string, k: Buffer | null, from = ""): string | null => {
    try {
      saver(k)(json);
    } catch (e) {
      clear();
      return `the new store couldn't be saved: ${reason(e)}`;
    }
    const saved = readCopy(bytes(file), k, k === null);
    if (saved.kind === "ok" && JSON.stringify(saved.json) === json) return null;
    clear();
    return `the new store didn't read back, so it wasn't kept${from}${saved.kind === "unreadable" ? `: ${saved.why}` : ""}`;
  };
  const waysBack = (k: Buffer): Ways => {
    const kept = (): Copy => readCopy(bytes(previous), k, false);
    const chosen = async (way: Way): Promise<{ json: string } | { failed: string }> => {
      if (way === "fresh") return { json: "{}" };
      if (way === "previous") {
        const prev = kept();
        return prev.kind === "ok" ? { json: JSON.stringify(prev.json) } : { failed: "the previous copy can't be read any more" };
      }
      const old = await legacy();
      if (old.kind === "none") return { failed: "the keys the Electron app saved aren't there any more" };
      if (old.kind === "unreadable") return { failed: `the keys the Electron app saved can't be read: ${old.why}` };
      return old.encrypted || platform === "linux" ? { json: JSON.stringify(old.json) } : { failed: "the keys the Electron app left are in plain text, and it only ever kept them encrypted here" };
    };
    return {
      previous: kept().kind === "ok" ? fs.statSync(previous).mtimeMs : null,
      legacy: legacyAt(),
      take: async (way) => {
        try {
          const from = await chosen(way);
          if ("failed" in from) return from.failed;
          if (bytes(file) !== null || bytes(backup) !== null) return "the store is back, so Channels left it as it is";
          const prev = bytes(previous);
          if (way !== "previous" && prev !== null) writePrivate(`${previous}-${Date.now()}`, prev, platform);
          return saveNew(from.json, k);
        } catch (e) {
          return reason(e);
        }
      },
    };
  };
  try {
    const main = bytes(file);
    const back = bytes(backup);
    const sealed = [main, back].some((b) => b !== null && isSealed(b));
    const looked = await lookup(key);
    const needsKey = looked.kind === "useless" ? sealedCopyIn(dir) : null;
    if (looked.kind === "useless" && needsKey && (sealed || (main === null && back === null))) return refuse(keychainWhy(looked.why), "keyless", needsKey);
    const found: Lookup = looked.kind !== "useless" ? looked : needsKey ? { kind: "failed", why: looked.why } : { kind: "none" };
    if (found.kind === "silent" || found.kind === "library") return refuse(`Channels couldn't ask your keyring: ${found.why}`, found.kind);
    if (found.kind === "locked") return refuse("your keyring stayed locked, so it didn't give Channels its store key", "locked");
    if (found.kind === "failed" && (sealed || platform !== "linux")) {
      const says = await key.keyring?.();
      return refuse(keychainWhy(found.why), says ? unasked(says) : "keychain");
    }
    if (found.kind === "none" && sealed) return refuse(keychainWhy("it holds no store key"), "keyless");
    if (main === null && back === null) {
      if (found.kind === "key") {
        const done = await key.finished().then(
          (f): { finished: boolean } | { failed: string } => ({ finished: f }),
          (e: unknown) => ({ failed: reason(e) }),
        );
        if ("failed" in done) return refuse(`the system keychain couldn't say whether the store key is marked ready, which it is once its first save reads back: ${done.failed}`, "keychain");
        if (done.finished)
          return {
            kind: "unreadable",
            why: "there's no store here, though the keychain still holds the key of one Channels saved, so it neither starts over nor imports the Electron app's keys in its place",
            file,
            cause: "deleted",
            ways: waysBack(found.key),
          };
      }
      const old = await legacy();
      if (old.kind === "unreadable") return refuse(`the keys the Electron app saved can't be read: ${old.why}`, old.keyless ? "legacy-keyless" : "legacy", old.file);
      if (old.kind === "ok" && !old.encrypted && platform !== "linux")
        return refuse("the keys the Electron app left are in plain text, and it only ever kept them encrypted here, so Channels won't take them", "legacy-plain", old.file);
      const made = found.kind === "none" ? await create(key) : found;
      if (made.kind === "failed" && platform !== "linux") return refuse(keychainWhy(made.why), "keychain");
      if (made.kind === "failed") {
        const says = await key.keyring?.();
        if (says && says.kind !== "no-keyring") return refuse(keychainWhy(made.why), unasked(says));
      }
      const k = made.kind === "key" ? made.key : null;
      const noKeychain = made.kind === "failed" ? made.why : null;
      if (old.kind === "ok" && old.encrypted && !k)
        return refuse(`the keys the Electron app saved in ${old.file} are encrypted, and without a keychain Channels would keep them in plain text: ${noKeychain}`, "keychain");
      if (k && made !== found) {
        const kept = await lookup(key);
        if (kept.kind !== "key" || !kept.key.equals(k)) return refuse(keychainWhy("it didn't keep the store key Channels just made"), "keychain");
      }
      const json = old.kind === "ok" ? JSON.stringify(old.json) : "{}";
      const unsaved = saveNew(json, k, old.kind === "ok" ? ` (the keys from ${old.file})` : "");
      if (unsaved !== null) {
        if (k && made !== found) await dropMade(key);
        return refuse(unsaved, "save");
      }
      const unmarked = k ? await markFinished(key, k) : null;
      return old.kind === "ok" ? open(old.json, old.file, k, noKeychain, unmarked) : open(null, null, k, noKeychain, unmarked);
    }
    let k = found.kind === "key" ? found.key : null;
    let noKeychain = found.kind === "failed" ? found.why : null;
    const plainOk = platform === "linux" && !sealed;
    const m = readCopy(main, k, plainOk);
    const b = readCopy(back, k, plainOk);
    const read = m.kind === "ok" ? m : b;
    if (read.kind !== "ok") return refuse(m.kind === "unreadable" ? m.why : b.kind === "unreadable" ? b.why : "it has no store", "copy");
    if (m.kind !== "ok" && back) writePrivate(file, back, platform);
    if (!read.sealed && found.kind === "none") {
      const made = await create(key);
      if (made.kind === "failed") noKeychain = made.why;
      else if (made.kind === "key") {
        const kept = await lookup(key);
        if (kept.kind === "key" && kept.key.equals(made.key)) k = made.key;
        else noKeychain = "it didn't keep the store key Channels just made";
      }
    }
    if (k && !read.sealed) {
      saver(k)(JSON.stringify(read.json));
      sealPrevious(k);
    }
    return open(read.json, null, k, noKeychain, k ? await markFinished(key, k) : null);
  } catch (e) {
    return refuse(reason(e), "save");
  }
}
