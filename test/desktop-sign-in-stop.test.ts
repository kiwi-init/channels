import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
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
const unpaired: string[] = [];
globalThis.fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.endsWith("/v1/config")) return Response.json({ githubClientId: CLIENT, githubSignIn: true });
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
const host: Host = {
  ...fakeHost().host,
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
  open({});
});

async function linking(): Promise<{ ended: Promise<string> }> {
  const seen = codes.length;
  const waiting = approve;
  const ended = Promise.resolve(calls.githubLink()).then(
    () => "linked",
    (e: unknown) => (e instanceof Error ? e.message : String(e)),
  );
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
});
