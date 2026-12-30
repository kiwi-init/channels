import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { useHost, type Host } from "../desktop/src/host.ts";
import { githubCalls } from "../desktop/src/ipc/github.ts";
import { signInCalls } from "../desktop/src/ipc/signin.ts";
import { storeCalls } from "../desktop/src/ipc/store.ts";
import { signIns } from "../desktop/src/sign-ins.ts";
import { signInToken, storeSignIns } from "../desktop/src/signin.ts";
import { mutate, openStore, store, type StoreFile } from "../desktop/src/store.ts";

const CLIENT = "Iv23liClient";
const serve = (config: object) => Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json(config) });
const github = serve({ githubClientId: CLIENT, githubSignIn: true });
const other = serve({ githubClientId: CLIENT, githubSignIn: true });
const none = serve({ githubSignIn: false });
const dev = serve({ githubSignIn: false, dev: true });
afterAll(() => {
  for (const s of [github, other, none, dev]) s.stop(true);
});

const LINK_TOKEN = `ghu_${"a".repeat(36)}`;
const link = (relay: string) => ({ login: "octocat", id: 583231, token: LINK_TOKEN, at: 1, relay, clientId: CLIENT });
const person = { name: "octocat", pk: "pk", xpk: "xpk", secret: "s" } as unknown as StoreFile["person"];

function open(file: Partial<StoreFile>): void {
  openStore({ where: () => "/data/kiwi-store.bin", load: () => ({ ok: true, file, resave: false }), save: () => {} });
}

const pushed: string[] = [];
const host = { push: (event: string) => void pushed.push(event), openExternal: async () => {}, tellKeys: () => {}, reload: () => {} } as unknown as Host;
useHost(host);

beforeEach(() => void (pushed.length = 0));

describe("on a relay that takes GitHub sign-in", () => {
  test("the GitHub link is the token for creating a channel and for the account", async () => {
    const relay = github.url.origin;
    open({ relayUrl: relay, github: link(relay) });
    expect(await signInToken()).toBe(LINK_TOKEN);
    expect(await signInCalls(host).getToken()).toBe(LINK_TOKEN);
  });

  test("a person key made before the link changes nothing: the GitHub sign-in is still the account's", async () => {
    const relay = github.url.origin;
    open({ relayUrl: relay, person, github: link(relay) });
    expect(await signInToken()).toBe(LINK_TOKEN);
  });

  test("signing in when already signed in hands back the token and starts no new GitHub flow", async () => {
    const relay = github.url.origin;
    open({ relayUrl: relay, github: link(relay) });
    expect(await signInCalls(host).signIn()).toEqual({ token: LINK_TOKEN });
    expect(pushed).toEqual([]);
  });

  test("signing out, unlinking, another account and another relay each end the sign-in, also when the same account comes back; a renewed link doesn't", async () => {
    const relay = github.url.origin;
    const openAs = (g: StoreFile["github"], relayUrl = relay) => open({ relayUrl, github: g });
    openAs(link(relay));
    let turn = storeSignIns.now();
    openAs({ ...link(relay), at: 2, token: `ghu_${"b".repeat(36)}` });
    expect([turn.over(), storeSignIns.now() === turn]).toEqual([false, true]);
    const ends: (() => void | Promise<void>)[] = [
      () => openAs({ ...link(relay), id: 7 }),
      () => openAs(link(relay), other.url.origin),
      async () => {
        await signInCalls(host).signOut();
        openAs(link(relay));
      },
      async () => {
        await githubCalls(host).githubUnlink();
        openAs(link(relay));
      },
    ];
    for (const end of ends) {
      openAs(link(relay));
      turn = storeSignIns.now();
      await end();
      expect(turn.over()).toBe(true);
      expect(storeSignIns.now().over()).toBe(false);
    }
  });

  test("a sign-in that ended stays ended when its account or its relay comes back", async () => {
    let account = "ada";
    const turns = signIns(() => account);
    const ada = turns.now();
    account = "grace";
    const grace = turns.now();
    account = "ada";
    expect([ada.over(), grace.over(), turns.now().over()]).toEqual([true, true, false]);
    expect(turns.now()).not.toBe(ada);

    const relay = github.url.origin;
    open({ relayUrl: relay, github: link(relay) });
    const turn = storeSignIns.now();
    await storeCalls(host).setRelayUrl(other.url.origin);
    await storeCalls(host).setRelayUrl(relay);
    expect(turn.over()).toBe(true);
  });

  test("signing out drops the GitHub token, so there is no token until the next sign-in asks GitHub again", async () => {
    const relay = github.url.origin;
    open({ relayUrl: relay, github: link(relay) });
    await signInCalls(host).signOut();
    expect(store.github?.token).toBe("");
    expect(await signInToken()).toBeNull();
  });

  test("signing out ends the sign-in before the relay answers, and leaves a link made meanwhile", async () => {
    let answer: () => void = () => {};
    const asked = Promise.withResolvers<void>();
    const slow = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () =>
        new Promise<Response>((ok) => {
          answer = () => ok(Response.json({ githubClientId: CLIENT, githubSignIn: true }));
          asked.resolve();
        }),
    });
    try {
      const relay = slow.url.origin;
      open({ relayUrl: relay, github: link(relay) });
      const turn = storeSignIns.now();
      const leaving = signInCalls(host).signOut();
      expect(turn.over()).toBe(true);
      await asked.promise;
      const between = storeSignIns.now();
      const next = { ...link(relay), token: `ghu_${"c".repeat(36)}` };
      mutate((s) => (s.github = next));
      answer();
      await leaving;
      expect(between.over()).toBe(true);
      expect(store.github?.token).toBe(next.token);
    } finally {
      slow.stop(true);
    }
  });

  test("a link made on another relay signs nobody in here", async () => {
    open({ relayUrl: github.url.origin, github: link(other.url.origin) });
    expect(await signInToken()).toBeNull();
  });

  test("a dev sign-in kept from a dev relay is no token here", async () => {
    open({ relayUrl: github.url.origin, signin: { access: "dev:octo" } });
    expect(await signInToken()).toBeNull();
  });
});

describe("on a relay without sign-in", () => {
  test("there is no token, and signing in says so", async () => {
    const relay = none.url.origin;
    open({ relayUrl: relay, github: link(relay) });
    expect(await signInToken()).toBeNull();
    await expect(signInCalls(host).signIn()).rejects.toThrow("this relay has no sign-in");
  });
});

describe("on a dev relay", () => {
  test("signing in asks for a name, the name is the token, and signing out forgets it", async () => {
    const relay = dev.url.origin;
    open({ relayUrl: relay });
    expect(await signInCalls(host).signIn()).toEqual({ dev: true });
    expect(await signInCalls(host).devSignIn("octo cat")).toEqual({ token: "dev:octocat" });
    expect(await signInToken()).toBe("dev:octocat");
    await signInCalls(host).signOut();
    expect(store.signin).toBeUndefined();
    expect(await signInToken()).toBeNull();
  });
});
