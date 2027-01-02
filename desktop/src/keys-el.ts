import { kwalletKeys, legacyPassword, libsecretKeys } from "./legacy-keys.ts";
import type { LegacyPassword } from "./legacy-store.ts";
import type { KeyDeps } from "./secrets.ts";
import { nodeKeys } from "./secrets-node.ts";
import type { KeySources } from "./store-sealed.ts";
import { keychainKey } from "./store-v2.ts";

const STORE_KEY = "store-key";

export const keyService = (identifier: string, packaged: boolean, platform: NodeJS.Platform = process.platform): string => (platform === "darwin" || !packaged ? identifier : "Channels");

export function elKeySources(service: string, platform: NodeJS.Platform = process.platform, deps: KeyDeps = nodeKeys(platform)): KeySources {
  const key = keychainKey(service, STORE_KEY, deps.secrets);
  if (platform === "darwin") {
    const legacy: LegacyPassword = async (name) => {
      const password = await deps.secrets.get({ service: `${name} Safe Storage`, name: `${name} Key` });
      return password === null ? [] : [password];
    };
    return { key, legacy };
  }
  const legacy = legacyPassword(platform, kwalletKeys, (name) => libsecretKeys(name, deps.libsecret));
  if (platform === "win32") return { key, legacy };
  return { key: { ...key, keyring: () => deps.keyringSays({ service, name: STORE_KEY }) }, legacy };
}
