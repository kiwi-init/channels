import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { SecretItem, Secrets } from "../desktop/src/secrets.ts";
import { isSealed, keychainKey, openStore, STORE_FILE } from "../desktop/src/store-v2.ts";
import { nodeRuntime } from "./node-runtime.ts";
import { spawnOwnedSync } from "./owned.ts";

setDefaultTimeout(60_000);

const desktop = join(import.meta.dir, "..", "desktop");
const out = join(desktop, "release-el", `store-node-${process.pid}`);
const dirs: string[] = [];
afterAll(() => {
  rmSync(out, { recursive: true, force: true });
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const STORE = { relayUrl: "https://channels.kiwiinit.com", person: { name: "Ana", pk: "pk", sk: "sk" }, channels: [] };

const node = nodeRuntime();

function memory(): { secrets: Secrets; items: Map<string, string> } {
  const items = new Map<string, string>();
  const at = (i: SecretItem): string => `${i.service}/${i.name}`;
  return {
    items,
    secrets: {
      get: async (i) => items.get(at(i)) ?? null,
      set: async ({ value, ...i }) => void items.set(at(i), value),
      delete: async (i) => items.delete(at(i)),
    },
  };
}

let built: Promise<string> | null = null;
const fixture = (): Promise<string> =>
  (built ??= Bun.build({
    entrypoints: [join(import.meta.dir, "fixtures", "store-node.ts")],
    outdir: out,
    naming: "store-node.mjs",
    target: "node",
    format: "esm",
    external: ["@napi-rs/keyring"],
  }).then((b) => {
    if (!b.success) throw new AggregateError(b.logs, "the Node fixture didn't build");
    return join(out, "store-node.mjs");
  }));

async function underNode(dir: string, service: string, name: string, env: Record<string, string> = {}): Promise<{ json: Record<string, unknown>; sealed: boolean; noKeychain: string | null }> {
  const run = spawnOwnedSync([node?.bin ?? "node", await fixture(), dir, service, name], { env: { ...process.env, ...node?.env, ...env } });
  if (run.exitCode !== 0) throw new Error(`the Node fixture failed: ${run.stderr.toString() || run.stdout.toString()}`);
  return JSON.parse(run.stdout.toString());
}

async function sealedUnderBun(secrets: Secrets, service: string, name: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "kiwi-store-node-"));
  dirs.push(dir);
  const first = await openStore({ dir, key: keychainKey(service, name, secrets), legacy: async () => ({ kind: "none" }) });
  if (first.kind !== "open") throw new Error(first.why);
  first.save(JSON.stringify(STORE));
  expect(first.sealed).toBe(true);
  expect(isSealed(readFileSync(join(dir, STORE_FILE)))).toBe(true);
  return dir;
}

async function reopened(dir: string, secrets: Secrets, service: string, name: string): Promise<Record<string, unknown> | null> {
  const again = await openStore({ dir, key: keychainKey(service, name, secrets), legacy: async () => ({ kind: "none" }) });
  if (again.kind !== "open") throw new Error(again.why);
  expect(again.sealed).toBe(true);
  return again.json;
}

describe.if(!!node)("a store Electrobun sealed, opened by Electron's Node", () => {
  test("opens with the same key, and what Node saves opens back under Bun", async () => {
    const { secrets, items } = memory();
    const dir = await sealedUnderBun(secrets, "Channels Test", "store-key-test");
    const key = items.get("Channels Test/store-key-test");
    expect(key).toBeString();
    const got = await underNode(dir, "Channels Test", "store-key-test", { KIWI_STORE_KEY: key ?? "" });
    expect(got).toMatchObject({ json: STORE, sealed: true, noKeychain: null });
    expect(await reopened(dir, secrets, "Channels Test", "store-key-test")).toMatchObject({ ...STORE, node: expect.any(String) });
  });

  const keyring = (() => {
    if (process.env["KIWI_EXPECT_KEYRING"] === "1" || process.platform === "win32") return true;
    if (process.platform !== "linux" || !Bun.which("secret-tool")) return false;
    const probe = spawnOwnedSync(["secret-tool", "search", "service", "Channels Test"]);
    return probe.exitCode === 0 || (probe.exitCode === 1 && !probe.stderr.toString().trim());
  })();

  test.if(keyring)("finds the key Bun.secrets put in the system keychain, and Bun finds the one Node puts there", async () => {
    const name = `store-key-${crypto.randomUUID()}`;
    const service = "Channels Test";
    try {
      const dir = await sealedUnderBun(Bun.secrets, service, name);
      const got = await underNode(dir, service, name);
      expect(got).toMatchObject({ json: STORE, sealed: true, noKeychain: null });
      expect(await reopened(dir, Bun.secrets, service, name)).toMatchObject({ ...STORE, node: expect.any(String) });
      expect(await Bun.secrets.get({ service, name: `${name}-node` })).toBe("written by node");
    } finally {
      for (const n of [name, `${name}-ready`, `${name}-node`]) await Bun.secrets.delete({ service, name: n });
    }
  });
});
