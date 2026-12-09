import { nodeKeys } from "../../desktop/src/secrets-node.ts";
import type { SecretItem, Secrets } from "../../desktop/src/secrets.ts";
import { keychainKey, openStore, readyMark } from "../../desktop/src/store-v2.ts";

const [dir, service, name] = process.argv.slice(2);
if (!dir || !service || !name) throw new Error("usage: store-node <dir> <service> <name>");

function given(key: string): Secrets {
  const items = new Map([
    [`${service}/${name}`, key],
    [`${service}/${name}-ready`, readyMark(key)],
  ]);
  const at = (i: SecretItem): string => `${i.service}/${i.name}`;
  return {
    get: async (i) => items.get(at(i)) ?? null,
    set: async ({ value, ...i }) => void items.set(at(i), value),
    delete: async (i) => items.delete(at(i)),
  };
}

const key = process.env["KIWI_STORE_KEY"];
const secrets = key ? given(key) : nodeKeys().secrets;
const opened = await openStore({ dir, key: keychainKey(service, name, secrets), legacy: async () => ({ kind: "none" }) });
if (opened.kind !== "open") throw new Error(`the store didn't open under Node: ${opened.why}`);
opened.save(JSON.stringify({ ...opened.json, node: process.versions.node }));
if (!key) await secrets.set({ service, name: `${name}-node`, value: "written by node" });
process.stdout.write(JSON.stringify({ json: opened.json, sealed: opened.sealed, noKeychain: opened.noKeychain }));
