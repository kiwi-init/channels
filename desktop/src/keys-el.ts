import { keySourcesWith, type KeySources } from "./launcher-key.ts";
import type { LegacyPassword } from "./legacy-store.ts";
import type { KeyDeps } from "./secrets.ts";
import { nodeKeys } from "./secrets-node.ts";
import { keychainKey } from "./store-v2.ts";

export const keyService = (identifier: string, packaged: boolean, platform: NodeJS.Platform = process.platform): string => (platform === "darwin" || !packaged ? identifier : "Channels");

export function elKeySources(service: string, platform: NodeJS.Platform = process.platform, deps: KeyDeps = nodeKeys(platform)): KeySources {
  if (platform !== "darwin") return keySourcesWith(deps, platform, process.env, service);
  const legacy: LegacyPassword = async (name) => {
    const key = await deps.secrets.get({ service: `${name} Safe Storage`, name: `${name} Key` });
    return key === null ? [] : [key];
  };
  return { key: keychainKey(service, "store-key", deps.secrets), legacy, done: () => {} };
}
