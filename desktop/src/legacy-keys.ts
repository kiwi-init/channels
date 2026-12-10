import { execFile } from "node:child_process";

import type { LegacyName, LegacyPassword } from "./legacy-store.ts";
import { childEnv } from "./child-env.ts";
import { secretToolLibsecret } from "./secret-tool.ts";
import type { LibsecretLookup } from "./secrets.ts";

export type DBusCall = (dest: string, path: string, method: string, args: readonly string[], timeoutMs: number) => Promise<string | null>;

const KWALLETS = [
  ["org.kde.kwalletd6", "/modules/kwalletd6"],
  ["org.kde.kwalletd5", "/modules/kwalletd5"],
  ["org.kde.kwalletd", "/modules/kwalletd"],
] as const;
const OPEN_MS = 120_000;
const CALL_MS = 10_000;

const dbusSend: DBusCall = (dest, path, method, args, timeoutMs) =>
  new Promise((resolve) => {
    execFile(
      "dbus-send",
      ["--session", "--print-reply", `--reply-timeout=${timeoutMs}`, `--dest=${dest}`, path, `org.kde.KWallet.${method}`, ...args],
      { timeout: timeoutMs + 5_000, env: childEnv() },
      (err, stdout) => resolve(err ? null : stdout),
    );
  });

export function replyValue(out: string | null): string | null {
  const m = /^\s+(?:string "(.*)"|(?:int32|int64|boolean) (\S+))\s*$/m.exec(out ?? "");
  return m ? (m[1] ?? m[2] ?? null) : null;
}

export const legacyPairs = (name: LegacyName): [string, string][] =>
  [`${name} Keys`, "Chromium Keys"].flatMap((folder): [string, string][] => [`${name} Safe Storage`, "Chromium Safe Storage"].map((key): [string, string] => [folder, key]));

export async function kwalletKeys(name: LegacyName, call: DBusCall = dbusSend): Promise<string[]> {
  for (const [dest, path] of KWALLETS) {
    if (replyValue(await call(dest, path, "isEnabled", [], CALL_MS)) !== "true") continue;
    const wallet = replyValue(await call(dest, path, "networkWallet", [], CALL_MS)) || "kdewallet";
    const handle = Number(replyValue(await call(dest, path, "open", [`string:${wallet}`, "int64:0", `string:${name}`], OPEN_MS)));
    if (!Number.isInteger(handle) || handle < 0) continue;
    const found: string[] = [];
    try {
      for (const [folder, key] of legacyPairs(name)) {
        const value = replyValue(await call(dest, path, "readPassword", [`int32:${handle}`, `string:${folder}`, `string:${key}`, `string:${name}`], CALL_MS));
        if (value && !found.includes(value)) found.push(value);
      }
    } finally {
      await call(dest, path, "close", [`int32:${handle}`, "boolean:false", `string:${name}`], CALL_MS);
    }
    if (found.length) return found;
  }
  return [];
}

export async function libsecretKeys(name: LegacyName, lookup: LibsecretLookup): Promise<string[]> {
  const found: string[] = [];
  for (const application of [name, "chromium"]) {
    try {
      const value = await lookup(application);
      if (value && !found.includes(value)) found.push(value);
    } catch {
      // No libsecret or GLib on this computer: KDE's wallet is the other place Chromium keeps the key.
      return found;
    }
  }
  return found;
}

export const legacyPassword =
  (
    platform: NodeJS.Platform = process.platform,
    kwallet: (name: LegacyName) => Promise<string[]> = kwalletKeys,
    libsecret: (name: LegacyName) => string[] | Promise<string[]> = (name) => libsecretKeys(name, secretToolLibsecret),
  ): LegacyPassword =>
  async (name) => {
    if (platform !== "linux") return [];
    const keys = [...(await libsecret(name))];
    for (const key of await kwallet(name)) if (!keys.includes(key)) keys.push(key);
    return keys;
  };
