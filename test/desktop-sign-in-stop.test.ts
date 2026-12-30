import { afterAll, beforeEach, describe, expect, mock, setSystemTime, test } from "bun:test";
import { join } from "node:path";
import type { ComputerView } from "../desktop/src/bridge.ts";
import { useHost, type Host } from "../desktop/src/host.ts";
import { openStore, store, upsertComputer, type StoreFile } from "../desktop/src/store.ts";
import { generateIdentity } from "@kiwi/core/identity.ts";
import { fakeHost } from "./fake-host.ts";

mock.module(join(import.meta.dir, "../desktop/src/open.ts"), () => ({
  browserEnv: () => ({}),
  openInBrowser: (url: string, fallback: (u: string) => Promise<void>) => fallback(url),
}));

const CLIENT = "Iv1.test";
const realFetch = globalThis.fetch;
afterAll(() => {
  globalThis.fetch = realFetch;
});

let relays = 0;
let relay = "";
let starts = 0;
let approve: () => void = () => {};
let dev = false;
let configAsked = 0;
let answerConfig: Promise<void> = Promise.resolve();
const unpaired: string[] = [];
globalThis.fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.endsWith("/v1/config")) {
      configAsked++;
      await answerConfig;
      return Response.json(dev ? { dev: true } : { githubClientId: CLIENT, githubSignIn: true });
    }
    if (url === "https://github.com/login/device/code") {
      starts++;
      return Response.json({ device_code: "device", user_code: `CODE-${starts}`, verification_uri: "https://github.com/login/device", expires_in: 900, interval: 0 });
    }
    if (url === "https://github.com/login/oauth/access_token")
      return new Promise<Response>((resolve) => {
        approve = () => resolve(Response.json({ access_token: "ghu_new" }));
      });
    if (url === "https://api.github.com/user") return Response.json({ login: "octocat", id: 7 });
    const machine = /\/v1\/machine\/(.+)$/.exec(url)?.[1];
    if (machine && init?.method === "DELETE") unpaired.push(machine);
    return new Response("not faked", { status: 404 });
  },
  { preconnect: realFetch.preconnect },
);

const codes: string[] = [];
const fake = fakeHost();
const host: Host = {
  ...fake.host,
  push: (name, value) => {
    if (name === "githubCode" && value && typeof value === "object" && "code" in value) codes.push(value.code);
  },
};
useHost(host);
const { githubCalls } = await import("../desktop/src/ipc/github.ts");
const { signInCalls } = await import("../desktop/src/ipc/signin.ts");
const { storeCalls } = await import("../desktop/src/ipc/store.ts");
const calls = { ...githubCalls(host), ...signInCalls(host), ...storeCalls(host) };

const open = (file: Partial<StoreFile>): void => openStore({ where: () => "memory", load: () => ({ ok: true, file: { relayUrl: relay, ...file }, resave: false }), save: () => {} });

beforeEach(() => {
  relay = `https://relay-${++relays}.example`;
  codes.length = 0;
  unpaired.length = 0;
  approve = () => {};
  dev = false;
  answerConfig = Promise.resolve();
  starts = 0;
  configAsked = 0;
  open({});
});

const outcome = (work: unknown, done: string): Promise<string> =>
  Promise.resolve(work).then(
    () => done,
    (e: unknown) => (e instanceof Error ? e.message : String(e)),
  );

async function linking(start: () => unknown = () => calls.githubLink()): Promise<{ ended: Promise<string> }> {
  const seen = codes.length;
  const waiting = approve;
  const ended = outcome(start(), "linked");
  for (let i = 0; i < 100 && (codes.length === seen || approve === waiting); i++) await Bun.sleep(5);
  expect(codes.length).toBe(seen + 1);
  return { ended };
}

async function approveLate(): Promise<void> {
  approve();
  await Bun.sleep(30);
}

describe("a GitHub sign-in that is under way", () => {
  test("links once GitHub approves it", async () => {
    const { ended } = await linking();
    approve();
    expect(await ended).toBe("linked");
    expect(store.github).toMatchObject({ login: "octocat", token: "ghu_new" });
  });

  test("can be cancelled: it ends at once, and an approval that comes later links nothing", async () => {
    const { ended } = await linking();
    await calls.githubCancel();
    expect(await ended).toBe("sign-in was stopped");
    await approveLate();
    expect(store.github).toBeUndefined();
  });

  test("starts over with a new code after a cancel, and the new one links", async () => {
    const first = await linking();
    await calls.githubCancel();
    const second = await linking();
    expect(codes[1]).not.toBe(codes[0]!);
    approve();
    expect(await second.ended).toBe("linked");
    expect(await first.ended).toBe("sign-in was stopped");
    expect(store.github?.token).toBe("ghu_new");
  });

  test("isn't finished after signing out", async () => {
    const { ended } = await linking();
    await calls.signOut();
    await approveLate();
    expect(await ended).toBe("sign-in was stopped");
    expect(store.github).toBeUndefined();
  });

  test("isn't finished after unlinking", async () => {
    const { ended } = await linking();
    await calls.githubUnlink();
    await approveLate();
    expect(await ended).toBe("sign-in was stopped");
    expect(store.github).toBeUndefined();
  });

  test("isn't finished after moving to another relay", async () => {
    const { ended } = await linking();
    await calls.setRelayUrl(`https://relay-${++relays}.example`);
    await approveLate();
    expect(await ended).toBe("sign-in was stopped");
    expect(store.github).toBeUndefined();
  });

  test("cancelling when none runs does nothing", async () => {
    await calls.githubCancel();
    expect(store.github).toBeUndefined();
  });
});

const stops: [string, () => unknown][] = [
  ["cancelling", () => calls.githubCancel()],
  ["signing out", () => calls.signOut()],
  ["unlinking", () => calls.githubUnlink()],
  ["moving to another relay", () => calls.setRelayUrl(`https://relay-${++relays}.example`)],
];

describe("signing in", () => {
  test.each(stops)("%s in its first moment ends it, before GitHub is asked for a code", async (_, stop) => {
    let answer: () => void = () => {};
    answerConfig = new Promise((resolve) => (answer = resolve));
    const ended = outcome(calls.signIn(), "signed in");
    const stopped = stop();
    answer();
    await stopped;
    expect(await ended).toBe("sign-in was stopped");
    await Bun.sleep(30);
    await approveLate();
    expect(starts).toBe(0);
    expect(codes).toEqual([]);
    expect(store.github).toBeUndefined();
  });

  test.each(stops)("%s while its code shows ends it, and a late approval signs nobody in", async (_, stop) => {
    const { ended } = await linking(() => calls.signIn());
    await stop();
    await approveLate();
    expect(await ended).toBe("sign-in was stopped");
    expect(store.github).toBeUndefined();
  });

  test("signing out in its first moment doesn't hand back the sign-in that was kept", async () => {
    open({ github: { login: "octocat", id: 7, token: "ghu_kept", at: 1, relay, clientId: CLIENT } });
    const ended = outcome(calls.signIn(), "signed in");
    await calls.signOut();
    expect(await ended).toBe("sign-in was stopped");
    expect(store.github?.token).toBe("");
  });

  test("on a dev relay, signing out in its first moment keeps nobody signed in", async () => {
    dev = true;
    const ended = outcome(calls.devSignIn("Ana"), "signed in");
    await calls.signOut();
    expect(await ended).toBe("sign-in was stopped");
    expect(store.signin).toBeUndefined();
  });

  test("after a stop, the next one works", async () => {
    const first = outcome(calls.signIn(), "signed in");
    await calls.githubCancel();
    const { ended } = await linking(() => calls.signIn());
    approve();
    expect(await ended).toBe("linked");
    expect(await first).toBe("sign-in was stopped");
    expect(store.github?.token).toBe("ghu_new");
  });

  test("once it is saved it has ended, so a cancel after that doesn't say it was stopped", async () => {
    const { ended } = await linking();
    const asked = configAsked;
    answerConfig = new Promise(() => {});
    setSystemTime(new Date(Date.now() + 11 * 60_000));
    try {
      await approveLate();
      expect(store.github?.token).toBe("ghu_new");
      await calls.githubCancel();
      expect(await ended).toBe("linked");
      expect(configAsked).toBe(asked);
    } finally {
      setSystemTime();
    }
  });
});

describe("forgetting a computer", () => {
  const computer = (machinePk: string, own = false): ComputerView => ({ label: machinePk, os: "linux", machinePk, machineXpk: "x", personPk: "p", at: 1, ...(own ? { own: true } : {}) });

  test("takes only that one, so a computer the app added meanwhile stays and keeps its pairing", async () => {
    const id = await generateIdentity("Ana");
    open({ person: { name: "Ana", pk: id.pk, sk: id.sk, xpk: id.xpk!, xsk: id.xsk! }, computers: [computer("own", true), computer("old")] });
    upsertComputer(computer("new"));
    await calls.forgetComputer("old");
    await Bun.sleep(30);
    expect(store.computers.map((c) => c.machinePk)).toEqual(["own", "new"]);
    expect(unpaired).toEqual(["old"]);
  });

  test("never takes this computer", async () => {
    open({ computers: [computer("own", true), computer("old")] });
    expect(() => calls.forgetComputer("own")).toThrow("stays");
    expect(store.computers.map((c) => c.machinePk)).toEqual(["own", "old"]);
  });

  test("an older page sends its whole list: this computer stays, and one missing from an old list still goes", async () => {
    open({ computers: [computer("own", true), computer("old")] });
    upsertComputer(computer("new"));
    await calls.saveComputers([computer("old")]);
    expect(store.computers.map((c) => c.machinePk)).toEqual(["own", "old"]);
    expect(store.computers[0]?.own).toBe(true);
  });

  test("an older page's list from before this computer was adopted doesn't undo that, so it still can't be forgotten", async () => {
    const id = await generateIdentity("Ana");
    open({ person: { name: "Ana", pk: id.pk, sk: id.sk, xpk: id.xpk!, xsk: id.xsk! }, computers: [computer("here"), computer("old")] });
    upsertComputer(computer("here", true));
    await calls.saveComputers([computer("here"), computer("old")]);
    expect(store.computers).toEqual([computer("here", true), computer("old")]);
    expect(() => calls.forgetComputer("here")).toThrow("stays");
    await Bun.sleep(30);
    expect(unpaired).toEqual([]);
  });
});

describe("the keys process hears whether the app is signed out", () => {
  const heard = (): unknown => fake.told.findLast((m) => m.type === "seats")?.signedOut;

  test("on a relay with GitHub sign-in, until it is signed in again", async () => {
    open({ github: { login: "octocat", id: 7, token: "ghu_kept", at: 1, relay, clientId: CLIENT } });
    await calls.signOut();
    expect(heard()).toBe(true);
    const { ended } = await linking(() => calls.signIn());
    approve();
    expect(await ended).toBe("linked");
    expect(heard()).toBe(false);
  });

  test("on a dev relay, until it is signed in again", async () => {
    dev = true;
    await calls.devSignIn("Ana");
    expect(heard()).toBe(false);
    await calls.signOut();
    expect(heard()).toBe(true);
    await calls.devSignIn("Ana");
    expect(heard()).toBe(false);
  });

  test("and signing out of one relay doesn't keep another one quiet", async () => {
    open({ github: { login: "octocat", id: 7, token: "ghu_kept", at: 1, relay, clientId: CLIENT } });
    await calls.signOut();
    await calls.setRelayUrl(`https://relay-${++relays}.example`);
    expect(heard()).toBe(false);
  });
});
