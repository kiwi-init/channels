import os from "node:os";
import path from "node:path";

import { legacyFile, readLegacyStore, type LegacyPassword } from "./legacy-store.ts";
import { openStore, type OpenStore, type Refusal, type StoreKey, type Ways } from "./store-v2.ts";
import type { StoreFile, StoreVault } from "./store.ts";

export function shellDataDir(identifier: string, channel: string, platform: NodeJS.Platform = process.platform, home: string = os.homedir(), env: NodeJS.ProcessEnv = process.env): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(identifier) || !/^[a-z0-9-]+$/.test(channel))
    throw new Error(`the app's data folder needs a plain identifier and channel, not ${JSON.stringify(identifier)} and ${JSON.stringify(channel)}`);
  const absolute = (v: string | undefined): string | undefined => (v && (platform === "win32" ? path.win32.isAbsolute(v) : path.isAbsolute(v)) ? v : undefined);
  const root =
    platform === "darwin"
      ? path.join(home, "Library", "Application Support")
      : platform === "win32"
        ? (absolute(env["LOCALAPPDATA"]) ?? path.join(home, "AppData", "Local"))
        : (absolute(env["XDG_DATA_HOME"]) ?? path.join(home, ".local", "share"));
  return path.join(root, identifier, channel);
}

export interface KeySources {
  key: StoreKey;
  legacy: LegacyPassword;
}

export interface SealedStoreOptions {
  dir: string;
  keys: KeySources;
  home?: string;
  platform?: NodeJS.Platform;
}

export const openSealedStore = ({ dir, keys, home = os.homedir(), platform = process.platform }: SealedStoreOptions): Promise<OpenStore> =>
  openStore({ dir, key: keys.key, legacy: () => readLegacyStore(keys.legacy, platform, home), legacyAt: () => legacyFile(platform, home), platform });

export const waysBack = (opened: OpenStore | null): Ways | null => (opened?.kind === "unreadable" ? (opened.ways ?? null) : null);

export const REFUSAL_ADVICE: Record<Refusal, string> = {
  keychain: "Unlock your keychain, then quit and reopen Channels.",
  locked: "Unlock your keyring, then ask again.",
  silent: "Your keyring service doesn't answer. Check that it's running, then ask again.",
  library: "The library that reads your keyring isn't installed. Install libsecret (libsecret-1-0 on Ubuntu and Debian), then ask again.",
  keyless: "Its key is no longer in your keychain. Restore your keychain from a backup, then reopen Channels.",
  deleted:
    "Your keychain still holds the key of a store, but there's none here. Put it back from a backup, or pick another way on in Channels' window: it won't start over by itself, so a store can't be replaced without you noticing.",
  legacy: "Nothing was changed: that file stays as it is. Unlock your keychain (KDE's wallet, or GNOME Keyring), then quit and reopen Channels.",
  "legacy-keyless":
    "Nothing was changed: that file stays as it is. If your keychain (KDE's wallet, or GNOME Keyring) is locked or wasn't running, unlock or start it, then quit and reopen Channels. Only if its key is gone for good, from a reinstalled system or a deleted wallet, move that file out of its folder to start without those keys.",
  "legacy-plain":
    "The earlier Channels app always encrypted that file on a Mac, so Channels won't take a plain copy. If you didn't put it there, someone else may have: move it out of its folder, then reopen Channels.",
  save: "Make sure your disk has room and Channels' data folder can be written, then reopen Channels.",
  copy: "Neither copy of the store opens with the key in your keychain. If you restored your keychain or the store, restore both from the same backup, then reopen Channels.",
};

export function v2Vault(opened: OpenStore): StoreVault {
  return {
    where: () => opened.file,
    load: () => (opened.kind === "open" ? { ok: true, file: opened.json as Partial<StoreFile> | null, resave: false } : { ok: false, why: opened.why, advice: REFUSAL_ADVICE[opened.cause] }),
    save: (file) => {
      if (opened.kind !== "open") throw new Error(`the store can't be saved: ${opened.why}`);
      opened.save(JSON.stringify(file));
    },
    atRest: () => (opened.kind === "open" ? { sealed: opened.sealed, why: opened.noKeychain } : { sealed: true, why: null }),
  };
}

export function plainNote(opened: OpenStore): string | null {
  if (opened.kind !== "open" || opened.noKeychain === null) return null;
  return `Channels keeps your keys in ${opened.file} without encryption, readable only by you (0600), because no keyring took them (${opened.noKeychain}); it seals them on a start when one does`;
}

export function unmarkedNote(opened: OpenStore): string | null {
  if (opened.kind !== "open" || opened.unmarked === null) return null;
  return `Your keychain didn't keep the mark that says your store key's first save finished (${opened.unmarked}). Your keys are saved, but until the keychain keeps that mark, Channels can't tell a missing store from a first start.`;
}
