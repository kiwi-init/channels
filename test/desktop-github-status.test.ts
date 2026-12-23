import { afterAll, expect, test } from "bun:test";
import type { Host } from "../desktop/src/host.ts";
import { githubCalls } from "../desktop/src/ipc/github.ts";
import { openStore, type StoreFile } from "../desktop/src/store.ts";

const host = { push: () => {}, openExternal: async () => {}, tellKeys: () => {} } as unknown as Host;
let online = true;
const serve = (config: object) => Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => (online ? Response.json(config) : new Response("bad gateway", { status: 502 })) });
const github = serve({ githubClientId: "Iv23liClient", githubSignIn: true });
const none = serve({ githubSignIn: false });
afterAll(() => {
  for (const s of [github, none]) s.stop(true);
});

function status(relayUrl: string) {
  openStore({ where: () => "/data/kiwi-store.bin", load: () => ({ ok: true, file: { relayUrl } as Partial<StoreFile>, resave: false }), save: () => {} });
  return githubCalls(host).githubStatus();
}

test("a relay that can't be asked says so, and is asked again next time", async () => {
  online = false;
  expect(await status(github.url.origin)).toEqual({ available: false, unreachable: true, account: null });
  online = true;
  expect(await status(github.url.origin)).toEqual({ available: true, signIn: true, account: null });
});

test("a relay without sign-in is not an unreachable one", async () => {
  online = true;
  expect(await status(none.url.origin)).toEqual({ available: false, account: null });
});
