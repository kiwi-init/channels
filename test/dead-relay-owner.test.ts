import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Channel } from "@kiwi/core/client.ts";
import { decodeJoinCode } from "@kiwi/core/join-code.ts";
import { generateIdentity } from "@kiwi/core/identity.ts";
import type { JoinRequest } from "@kiwi/core/membership.ts";
import { provePerson } from "@kiwi/core/person.ts";
import type { ChannelIdentityView, FollowEvent } from "../desktop/src/bridge.ts";
import { useHost } from "../desktop/src/host.ts";
import { Keyring, type KeyHost } from "../desktop/src/keyring.ts";
import { answerKeys, type KeysAnswer } from "../desktop/src/keys-host.ts";
import { acceptSeat, channelAccess, movedRelay, putAside, takeBack, settleSeat, withAccess, withClosing } from "../desktop/src/seats.ts";
import { asideSeats } from "../desktop/src/public-channel.ts";
import { listedChannels, openStore, snapshot, store, type StoreFile } from "../desktop/src/store.ts";
import { startRelay } from "../src/relay/bun.ts";
import { memoryBudget } from "./check.ts";
import { fakeHost } from "./fake-host.ts";

setDefaultTimeout(30_000);

const dataDir = mkdtempSync(join(tmpdir(), "kiwi-dead-relay-"));
const otherDir = mkdtempSync(join(tmpdir(), "kiwi-empty-relay-"));
let server: ReturnType<typeof startRelay>;
let empty: ReturnType<typeof startRelay>;
let page: ReturnType<typeof Bun.serve>;
let relay: string;
const NOWHERE = "http://127.0.0.1:9";

beforeAll(() => {
  server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir });
  empty = startRelay({ port: 0, hostname: "127.0.0.1", dataDir: otherDir });
  page = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("<!doctype html><title>Parked domain</title>", { headers: { "content-type": "text/html" } }) });
  relay = server.url.origin;
});
afterAll(() => {
  server.stop(true);
  empty.stop(true);
  page.stop(true);
  for (const dir of [dataDir, otherDir]) rmSync(dir, { recursive: true, force: true });
});

async function app(name: string) {
  const person = await generateIdentity(name);
  const held = { channels: [] as ChannelIdentityView[], aside: [] as unknown, at: relay };
  const host: KeyHost = {
    relay: () => held.at,
    seats: () => held.channels,
    save: async (entry, approved) => void (held.channels = acceptSeat(held.channels, entry, approved)),
    access: async (code, pk, access) => void (held.channels = withAccess(held.channels, code, pk, access)),
    forget: async (code) => void (held.channels = held.channels.filter((c) => c.code !== code)),
    settle: async (code, how) => {
      const next = settleSeat(held.channels, code, how, held.at);
      if (next) held.channels = next;
      return !!next;
    },
    aside: {
      put: async (code) => void Object.assign(held, putAside(held, code, held.at)),
      back: async (code) => void Object.assign(held, takeBack(held, code, held.at)),
      closing: async (code, on) => void (held.channels = withClosing(held.channels, code, on)),
    },
    prove: async (code, memberPk) => ({ person: await provePerson(person, decodeJoinCode(code).roomId, memberPk) }),
    githubToken: async () => null,
    person: () => person.pk,
    mine: () => null,
    budget: memoryBudget(),
  };
  return { held, keys: () => new Keyring(host) };
}

async function owner() {
  const a = await app("Ada");
  const code = (await a.keys().create("away", null, { name: "Ada" })).code!;
  return { ...a, code };
}

const seatIn = (list: ChannelIdentityView[], code: string) => list.find((c) => c.code === code);

describe("does the relay still have the channel", () => {
  test("a relay that answers for it does", async () => {
    const { keys, code } = await owner();
    expect(await keys().relayHas(code)).toBe("yes");
  });

  test("no answer, a web page and a relay that doesn't know the channel all mean it doesn't", async () => {
    const { held, keys, code } = await owner();
    for (const [at, has] of [
      [NOWHERE, "away"],
      [page.url!.origin, "away"],
      [empty.url.origin, "no"],
    ] as const) {
      held.at = at;
      expect([at, await keys().relayHas(code)]).toEqual([at, has]);
    }
  });

  test("a relay that refuses this member still has the channel", async () => {
    const { keys, code } = await owner();
    const bo = await app("Bo");
    await bo.keys().requestJoin(code, "bo");
    await keys().callRaw(code, "requests", []);
    await bo.keys().joinStatus(code);
    const ask = ((await keys().callRaw(code, "requests", [])) as JoinRequest[])[0]!;
    await keys().callRaw(code, "approve", [ask]);
    expect((await bo.keys().joinStatus(code)).status).toBe("in");
    await keys().callRaw(code, "remove", [ask.pk]);
    expect(await bo.keys().relayHas(code)).toBe("yes");
    expect(await bo.keys().setAside(code)).toBe(false);
    expect(seatIn(bo.held.channels, code)).toBeDefined();
  });
});

describe("setting a channel aside", () => {
  test("changes nothing while the relay still has it", async () => {
    const { held, keys, code } = await owner();
    expect(await keys().setAside(code)).toBe(false);
    expect(held.aside).toEqual([]);
    expect(seatIn(held.channels, code)).toBeDefined();
  });

  test("moves it with its key and its relay, and bringing it back changes nothing in it", async () => {
    const { held, keys, code } = await owner();
    const before = structuredClone(seatIn(held.channels, code)!);
    held.at = NOWHERE;
    expect(await keys().setAside(code)).toBe(true);
    expect(held.channels).toEqual([]);
    expect(held.aside).toEqual([{ ...before, relay: NOWHERE }]);
    await keys().bringBack(code);
    expect(held.aside).toEqual([]);
    expect(held.channels).toEqual([before]);
    held.at = relay;
    expect(await keys().callRaw(code, "head", [])).toBeNumber();
  });

  test("a channel of another relay stays that relay's when it comes back", async () => {
    const { held, code } = await owner();
    const aside = putAside(held, code, "https://old.example");
    expect(seatIn(takeBack(aside, code, relay).channels, code)?.relay).toBe("https://old.example");
    expect(seatIn(takeBack(aside, code, "https://old.example").channels, code)?.relay).toBeUndefined();
    expect(seatIn(movedRelay(takeBack(aside, code, relay).channels, relay, "https://old.example"), code)?.relay).toBeUndefined();
  });

  test("a channel joined again meanwhile under another key is not overwritten", async () => {
    const { held, code } = await owner();
    const aside = putAside(held, code, relay);
    const other = { ...held.channels[0]!, pk: "another", sk: "made-up" };
    expect(() => takeBack({ ...aside, channels: [other] }, code, relay)).toThrow("already in this channel");
  });
});

describe("two keys for one channel", () => {
  test("are never merged: the move is refused and both stay", async () => {
    const { held, code } = await owner();
    const aside = putAside(held, code, relay);
    const member = { ...held.channels[0]!, pk: "another", sk: "made-up" };
    const both = { channels: [member], aside: aside.aside };
    expect(() => putAside(both, code, relay)).toThrow("another key for this channel is already set aside");
    expect(both).toEqual({ channels: [member], aside: aside.aside });
  });

  test("and the same key is replaced only by one that still opens everything", async () => {
    const { held, code } = await owner();
    const seat = held.channels[0]!;
    const { aside } = putAside(held, code, relay);
    expect(asideSeats(putAside({ channels: [seat], aside }, code, relay).aside)).toHaveLength(1);
    const poorer = { ...seat, access: { ...channelAccess(seat)!, keys: {} } };
    expect(() => putAside({ channels: [poorer], aside }, code, relay)).toThrow("can't change");
  });
});

test("a seat that is there twice is replaced only when no copy would lose an epoch key, in both directions", async () => {
  const { held, code } = await owner();
  const seat = held.channels[0]!;
  const access = channelAccess(seat)!;
  const richer = { ...seat, access: { ...access, keys: { ...access.keys, "1": "made-up" } } };
  const setAside = (c: ChannelIdentityView) => asideSeats(putAside({ channels: [c], aside: [] }, code, relay).aside)[0]!;
  for (const twice of [
    [seat, richer],
    [richer, seat],
  ]) {
    expect(() => putAside({ channels: [seat], aside: twice.map(setAside) }, code, relay)).toThrow("can't change");
    expect(() => takeBack({ channels: twice, aside: [setAside(seat)] }, code, relay)).toThrow("can't change");
    expect(asideSeats(putAside({ channels: [richer], aside: twice.map(setAside) }, code, relay).aside)).toEqual([setAside(richer)]);
  }
});

describe("an entry of the second list", () => {
  test("never brings a wish to delete back with it", async () => {
    const { held, code } = await owner();
    const [entry] = asideSeats(putAside(held, code, relay).aside);
    for (const closing of [true, "false"]) expect(takeBack({ channels: [], aside: [{ ...entry, closing }] }, code, relay).channels[0]).not.toHaveProperty("closing");
  });

  test("is left alone when its code is another room's", async () => {
    const { held, code } = await owner();
    const { code: other } = await owner();
    const entry = { ...asideSeats(putAside(held, code, relay).aside)[0]!, code: other };
    expect(asideSeats([entry, { ...entry, code: "not a code" }])).toEqual([]);
    expect(() => takeBack({ channels: [], aside: [entry] }, other, relay)).toThrow("isn't set aside");
  });
});

describe("a second list that is damaged", () => {
  const broken = [null, 7, { code: "mc2-torn" }, { label: "no key", pk: "pk", code: "mc2-torn" }];

  test("keeps what it can't read as it is, and the rest still works", async () => {
    const { held, keys, code } = await owner();
    held.aside = broken;
    held.at = NOWHERE;
    expect(await keys().setAside(code)).toBe(true);
    expect(held.aside).toEqual([...broken, expect.objectContaining({ code })]);
    await expect(keys().bringBack("mc2-torn")).rejects.toThrow("isn't set aside");
    await keys().bringBack(code);
    expect(held.aside).toEqual(broken);
    expect(seatIn(held.channels, code)).toBeDefined();
  });

  test("is still kept when it isn't a list at all", async () => {
    const { held, keys, code } = await owner();
    held.aside = { torn: true };
    held.at = NOWHERE;
    expect(asideSeats(held.aside)).toEqual([]);
    expect(await keys().setAside(code)).toBe(true);
    expect(held.aside).toEqual([{ torn: true }, expect.objectContaining({ code })]);
  });
});

test("another server that says the owner isn't a member doesn't have the channel: it can be set aside", async () => {
  const { held, keys, code } = await owner();
  const other = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ error: "not a member" }, { status: 403 }) });
  held.at = other.url!.origin;
  expect(await keys().relayHas(code)).toBe("away");
  expect(await keys().setAside(code)).toBe(true);
  other.stop(true);
});

describe("the owner's wish to delete", () => {
  test("is noted before the relay is asked, so a deletion whose answer got lost is still known", async () => {
    const { held, keys, code } = await owner();
    const lossy = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (req) => {
        const at = new URL(req.url);
        await fetch(`${relay}${at.pathname}${at.search}`, { method: req.method, headers: req.headers });
        return new Response("<title>Bad gateway</title>", { status: 502 });
      },
    });
    held.at = lossy.url!.origin;
    await expect(keys().callRaw(code, "close", [])).rejects.toThrow();
    lossy.stop(true);
    held.at = relay;
    expect(seatIn(held.channels, code)?.closing).toBe(true);
    expect(await keys().relayHas(code)).toBe("no");
    expect(seatIn(held.channels, code)?.closing).toBe(true);
  });

  test("is dropped once the relay shows it still has the channel, asked or followed", async () => {
    const { held, keys, code } = await owner();
    const mark = async () => {
      held.at = NOWHERE;
      await expect(keys().callRaw(code, "close", [])).rejects.toThrow();
      expect(seatIn(held.channels, code)?.closing).toBe(true);
      held.at = relay;
    };
    await mark();
    expect(await keys().relayHas(code)).toBe("yes");
    expect(seatIn(held.channels, code)?.closing).toBeUndefined();
    await mark();
    const opened = Promise.withResolvers<void>();
    const stop = keys().follow(code, 0, (e: FollowEvent) => {
      if (e._tag === "Open") opened.resolve();
    });
    await opened.promise;
    stop();
    expect(seatIn(held.channels, code)?.closing).toBeUndefined();
  });

  test("is dropped when the app hears that the relay is away, so a delete that failed never takes the key later", async () => {
    const { held, keys, code } = await owner();
    held.at = NOWHERE;
    await expect(keys().callRaw(code, "close", [])).rejects.toThrow();
    expect(await keys().relayHas(code)).toBe("away");
    expect(seatIn(held.channels, code)?.closing).toBeUndefined();
  });

  test("that couldn't be taken off is asked about again at the next start", async () => {
    const { held, keys, code } = await owner();
    held.channels = withClosing(held.channels, code, true);
    await keys().settleClosing();
    expect(seatIn(held.channels, code)?.closing).toBeUndefined();
  });

  test("goes when the channel is set aside instead", async () => {
    const { held, keys, code } = await owner();
    held.at = NOWHERE;
    await expect(keys().callRaw(code, "close", [])).rejects.toThrow();
    expect(await keys().setAside(code)).toBe(true);
    expect(asideSeats(held.aside)).toMatchObject([{ code }]);
    expect(asideSeats(held.aside)[0]?.closing).toBeUndefined();
  });
});

test("a page that answers a delete or a leave is not the relay saying it's done", async () => {
  const { held, keys, code } = await owner();
  const seat = seatIn(held.channels, code)!;
  for (const body of ["{}", '{"ok":true}', "[]"]) {
    const portal = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(body, { headers: { "content-type": "application/json" } }) });
    const ch = new Channel(channelAccess(seat)!, portal.url!.origin, { name: "Ada", pk: seat.pk, sk: seat.sk });
    await expect(ch.close()).rejects.toThrow("didn't come from the relay");
    if (body === "{}") await expect(ch.leave()).rejects.toThrow("didn't come from the relay");
    portal.stop(true);
  }
  expect(await keys().relayHas(code)).toBe("yes");
});

describe("the app's store", () => {
  const asked = (m: Parameters<typeof answerKeys>[0]) => new Promise<KeysAnswer>((done) => answerKeys(m, (extra) => done(extra ?? {})));

  test("keeps a channel set aside with its key, still counts it as listed for the person's other devices, and shows the window no key", async () => {
    const { held, code } = await owner();
    const seat = structuredClone(held.channels[0]!);
    useHost(fakeHost().host);
    let file: Partial<StoreFile> = { channels: held.channels, relayUrl: relay };
    openStore({ where: () => "/data/kiwi-store.bin", load: () => ({ ok: true, file, resave: false }), save: (next) => void (file = structuredClone(next)) });
    const listed = listedChannels(store);
    expect(await asked({ type: "aside", id: 1, code })).toEqual({});
    expect(file.channels).toEqual([]);
    expect(file.aside).toEqual([{ ...seat, relay }]);
    expect(store.forgotten ?? []).toEqual([]);
    expect(listedChannels(store)).toEqual(listed);
    expect(snapshot().aside?.map((c) => c.code)).toEqual([code]);
    expect(JSON.stringify(snapshot())).not.toContain(seat.sk);
    expect(await asked({ type: "back", id: 2, code })).toEqual({});
    expect(file.channels).toEqual([seat]);
    expect(file.aside).toEqual([]);
    expect((await asked({ type: "back", id: 3, code })).error).toContain("isn't set aside");
  });
});
