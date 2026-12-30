import { appSecretTool } from "./secret-tool.ts";
import type { KeyDeps, SecretItem, Secrets } from "./secrets.ts";

const utf8 = new TextDecoder("utf-8", { fatal: true });

function keyringSecrets(platform: NodeJS.Platform): Secrets {
  const entry = async ({ service, name }: SecretItem) => {
    const { AsyncEntry } = await import("@napi-rs/keyring");
    return platform === "win32" ? AsyncEntry.withTarget(`${service}/${name}`, service, name) : new AsyncEntry(service, name);
  };
  return {
    get: async (item) => {
      const bytes = await (await entry(item)).getSecret();
      return bytes === null ? null : utf8.decode(new Uint8Array(bytes));
    },
    set: async ({ value, ...item }) => (await entry(item)).setSecret(new TextEncoder().encode(value)),
    delete: async (item) => (await entry(item)).deleteCredential(),
  };
}

const nodeSecrets = (platform: NodeJS.Platform = process.platform): Secrets => (platform === "linux" ? appSecretTool().secrets : keyringSecrets(platform));

export const nodeKeys = (platform: NodeJS.Platform = process.platform): KeyDeps => ({
  secrets: nodeSecrets(platform),
  libsecret: (application) => appSecretTool().libsecret(application),
  unsetenv: (name) => void Reflect.deleteProperty(process.env, name),
});
