import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { signRequest } from "@kiwi/core/auth.ts";
import { bookClient, bookReaders, bookScope, followBooks, nextEntries, openBook, sealBook, type BookEntry, type ChannelBook } from "@kiwi/core/book.ts";
import { newRoomId } from "@kiwi/core/crypto.ts";
import { encodeJoinCode, ownerFingerprint } from "@kiwi/core/join-code.ts";
import { certUntil, nextLink, readDeviceList, rootLink, type DeviceLink, type DeviceList } from "@kiwi/core/devices.ts";
import { generateIdentity, withExchangeKey, type Identity } from "@kiwi/core/identity.ts";
import { startRelay } from "../src/relay/bun.ts";

const dataDir = mkdtempSync(join(tmpdir(), "kiwi-book-relay-"));
let server: ReturnType<typeof startRelay>;
let relay: string;

beforeAll(() => {
  server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir });
  relay = server.url.origin;
});

afterAll(() => {
  server.stop(true);
  rmSync(dataDir, { recursive: true, force: true });
});

const key = async (name: string): Promise<Identity> => withExchangeKey(await generateIdentity(name));
const codeFor = async (): Promise<string> => encodeJoinCode({ roomId: newRoomId(), ownerFp: await ownerFingerprint((await generateIdentity("owner")).pk) });

async function listOf(links: DeviceLink[]): Promise<DeviceList> {
  const read = await readDeviceList(links);
  if (!read.ok) throw new Error(read.why);
  return read.list;
}

async function household(): Promise<{ person: Identity; desk: Identity; phone: Identity; links: DeviceLink[] }> {
  const person = await key("Jow");
  const desk = await key("desk");
  const phone = await key("phone");
  const root = await rootLink(person, { pk: desk.pk, xpk: desk.xpk!, label: "studio", os: "macOS", as: "desktop" });
  const add = await nextLink(await listOf([root]), desk, { op: "add", device: phone.pk, dxpk: phone.xpk!, label: "iPhone", os: "iOS", as: "phone", approve: false, until: certUntil(Date.now()) });
  return { person, desk, phone, links: [root, add] };
}

type Body = Parameters<typeof nextLink>[2];

const adding = (d: Identity, as: "desktop" | "phone"): Body => ({ op: "add", device: d.pk, dxpk: d.xpk!, label: d.name, os: "Linux", as, approve: as === "desktop", until: certUntil(Date.now()) });
const extend = async (links: DeviceLink[], signer: Identity, body: Body): Promise<DeviceLink[]> => [...links, await nextLink(await listOf(links), signer, body)];

async function publish(writer: Identity, person: string, links: DeviceLink[], entries: BookEntry[], at: number): Promise<boolean> {
  const list = await listOf(links);
  return bookClient(relay, writer, person).put(links, at, await sealBook(writer, person, bookReaders(list), entries, at));
}

async function read(reader: Identity, person: string, links: DeviceLink[]): Promise<ChannelBook[]> {
  const list = await listOf(links);
  const slots = (await bookClient(relay, reader, person).slots()) ?? [];
  return (await Promise.all(slots.map((s) => openBook(reader, s, list)))).filter((b): b is ChannelBook => !!b);
}

describe("the channel book at the relay (T30)", () => {
  test("a desktop writes its channels sealed to each device, and the phone opens them", async () => {
    const h = await household();
    const a = await codeFor();
    const entries = nextEntries([], [{ label: "onemouse", code: a }], 1_000);
    expect(await publish(h.desk, h.person.pk, h.links, entries, Date.now())).toBe(true);
    const books = await read(h.phone, h.person.pk, h.links);
    expect(books).toHaveLength(1);
    expect(books[0]!.channels).toEqual(entries);
    expect((await read(h.desk, h.person.pk, h.links))[0]!.channels).toEqual(entries);
  });

  test("a stranger's key can neither write nor read the book", async () => {
    const h = await household();
    const stranger = await key("stranger");
    await publish(h.desk, h.person.pk, h.links, nextEntries([], [{ label: "onemouse", code: await codeFor() }], 1), Date.now());
    await expect(publish(stranger, h.person.pk, h.links, [], Date.now() + 1)).rejects.toThrow("403");
    await expect(bookClient(relay, stranger, h.person.pk).slots()).rejects.toThrow("403");
  });

  test("a phone can't write the book, and an older write from the same desktop is turned away", async () => {
    const h = await household();
    const at = Date.now();
    await publish(h.desk, h.person.pk, h.links, [], at);
    await expect(publish(h.phone, h.person.pk, h.links, [], at + 1)).rejects.toThrow("403");
    await expect(publish(h.desk, h.person.pk, h.links, [], at - 1)).rejects.toThrow("409");
  });

  const answerFor = async (reader: Identity, person: string): Promise<{ status: number; body: unknown }> => {
    const path = `/v1/person/${person}/book`;
    const res = await fetch(relay + path, { headers: { authorization: `Bearer ${await signRequest(reader, bookScope(person), "GET", path, "")}` } });
    return { status: res.status, body: await res.json() };
  };

  test("the person's devices get the kept device list with the book; a stranger gets none", async () => {
    const h = await household();
    await publish(h.desk, h.person.pk, h.links, [], Date.now());
    expect((await answerFor(h.phone, h.person.pk)).body).toMatchObject({ links: h.links, slots: [{ device: h.desk.pk }] });
    const longer = await extend(h.links, h.desk, adding(await key("tablet"), "phone"));
    await publish(h.desk, h.person.pk, longer, [], Date.now() + 1);
    expect((await answerFor(h.phone, h.person.pk)).body).toMatchObject({ links: longer });
    expect(await answerFor(await key("stranger"), h.person.pk)).toEqual({ status: 403, body: { tag: "Forbidden", error: "only the person's own devices read their channel book" } });
  });

  test("a removed phone gets the list up to its own removal and nothing after it", async () => {
    const h = await household();
    const removed = await extend(h.links, h.desk, { op: "revoke", device: h.phone.pk });
    const later = await extend(removed, h.desk, adding(await key("new phone"), "phone"));
    await publish(h.desk, h.person.pk, later, [], Date.now());
    expect(await answerFor(h.phone, h.person.pk)).toEqual({ status: 403, body: { tag: "Forbidden", error: "only the person's own devices read their channel book", links: removed } });
  });

  test("a list that doesn't continue the kept one is turned away, however long, and changes nothing", async () => {
    const h = await household();
    const laptop = await key("laptop");
    const withLaptop = await extend(h.links, h.desk, adding(laptop, "desktop"));
    const without = await extend(withLaptop, h.desk, { op: "revoke", device: laptop.pk });
    const at = Date.now();
    await publish(h.desk, h.person.pk, without, [], at);
    const same = await extend(withLaptop, laptop, adding(await key("one"), "phone"));
    const longer = await extend(same, laptop, adding(await key("two"), "phone"));
    const cutting = await extend(
      await extend(await extend(withLaptop, laptop, { op: "revoke", device: h.desk.pk }), laptop, { op: "revoke", device: h.phone.pk }),
      laptop,
      adding(await key("three"), "phone"),
    );
    for (const links of [same, longer, cutting]) await expect(publish(laptop, h.person.pk, links, [], at + 1)).rejects.toThrow("409");
    await expect(publish(laptop, h.person.pk, withLaptop, [], at + 1)).rejects.toThrow("403");
    expect(await publish(h.desk, h.person.pk, h.links, [], at + 2)).toBe(true);
    await expect(bookClient(relay, laptop, h.person.pk).slots()).rejects.toThrow("403");
    expect(await read(h.phone, h.person.pk, without)).toHaveLength(1);
    const more = await extend(without, h.desk, adding(await key("tablet"), "phone"));
    expect(await publish(h.desk, h.person.pk, more, [], at + 3)).toBe(true);
  });

  test("of writes that arrive together, none puts back an older list", async () => {
    for (let round = 0; round < 5; round++) {
      const h = await household();
      const laptop = await key("laptop");
      const withLaptop = await extend(h.links, h.desk, adding(laptop, "desktop"));
      const without = await extend(withLaptop, h.desk, { op: "revoke", device: laptop.pk });
      const at = Date.now();
      await publish(h.desk, h.person.pk, withLaptop, [], at);
      const put = (who: Identity, links: DeviceLink[], when: number) => publish(who, h.person.pk, links, [], when).catch(() => false);
      const [, cut] = await Promise.all([put(laptop, withLaptop, at + 1), put(h.desk, without, at + 2), put(laptop, withLaptop, at + 3)]);
      if (!cut) expect(await put(h.desk, without, at + 4)).toBe(true);
      await expect(bookClient(relay, laptop, h.person.pk).slots()).rejects.toThrow("403");
    }
  });

  test("two desktops keep a slot each, and a revoked desktop's slot is dropped", async () => {
    const h = await household();
    const desk2 = await key("desk2");
    const added = [
      ...h.links,
      await nextLink(await listOf(h.links), h.desk, { op: "add", device: desk2.pk, dxpk: desk2.xpk!, label: "laptop", os: "macOS", as: "desktop", approve: true, until: certUntil(Date.now()) }),
    ];
    const a = await codeFor();
    const b = await codeFor();
    await publish(h.desk, h.person.pk, added, nextEntries([], [{ label: "a", code: a }], 1), Date.now());
    await publish(desk2, h.person.pk, added, nextEntries([], [{ label: "b", code: b }], 2), Date.now());
    const both = await read(h.phone, h.person.pk, added);
    expect([...followBooks(both).values()].map((e) => ("code" in e ? e.code : null)).sort()).toEqual([a, b].sort());

    const cut = [...added, await nextLink(await listOf(added), h.desk, { op: "revoke", device: desk2.pk })];
    await publish(h.desk, h.person.pk, cut, nextEntries([], [{ label: "a", code: a }], 1), Date.now() + 5);
    const after = await read(h.phone, h.person.pk, cut);
    expect(after.map((x) => x.device)).toEqual([h.desk.pk]);
  });

  test("a box the relay swaps for one it sealed itself doesn't open", async () => {
    const h = await household();
    const forger = await key("forger");
    const list = await listOf(h.links);
    const boxes = await sealBook(forger, h.person.pk, bookReaders(list), nextEntries([], [{ label: "trap", code: await codeFor() }], 1), 7);
    expect(await openBook(h.phone, { device: h.desk.pk, at: 7, box: boxes[h.phone.pk]! }, list)).toBeNull();
    expect(await openBook(h.phone, { device: forger.pk, at: 7, box: boxes[h.phone.pk]! }, list)).toBeNull();
  });

  test("a relay without the book answers 404, which the client reads as no book", async () => {
    const old = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("not found", { status: 404 }) });
    try {
      const h = await household();
      expect(await bookClient(old.url.origin, h.phone, h.person.pk).slots()).toBeNull();
      expect(await bookClient(old.url.origin, h.desk, h.person.pk).put(h.links, 1, {})).toBe(false);
    } finally {
      old.stop(true);
    }
  });
});

describe("following the book (T30)", () => {
  let a = "";
  let b = "";
  let roomA = "";
  beforeAll(async () => {
    a = await codeFor();
    b = await codeFor();
    roomA = (nextEntries([], [{ label: "a", code: a }], 1)[0] as { room: string }).room;
  });

  test("a channel gone from the desktop's list becomes a leave, kept for a while, and the joined time stays put", () => {
    const first = nextEntries(
      [],
      [
        { label: "a", code: a },
        { label: "b", code: b },
      ],
      10,
    );
    expect(
      nextEntries(
        first,
        [
          { label: "a", code: a },
          { label: "b", code: b },
        ],
        20,
      ),
    ).toEqual(first);
    const left = nextEntries(first, [{ label: "b", code: b }], 30);
    expect(left).toContainEqual({ room: roomA, at: 30, left: true });
    expect(nextEntries(left, [{ label: "b", code: b }], 40)).toEqual(left);
    expect(nextEntries(left, [{ label: "b", code: b }], 30 + 31 * 86_400_000).some((e) => e.room === roomA)).toBe(false);
  });

  test("a desktop that lists no channels at all leaves the book as it was (T302)", () => {
    const first = nextEntries(
      [],
      [
        { label: "a", code: a },
        { label: "b", code: b },
      ],
      10,
    );
    expect(nextEntries(first, [], 20)).toEqual(first);
    const left = nextEntries(first, [{ label: "b", code: b }], 30);
    expect(nextEntries(left, [], 40)).toEqual(left);
    expect(nextEntries(first, [], 50, new Set([roomA]))).toEqual([{ room: roomA, at: 50, left: true }, first[1]!]);
  });

  test("the newest word on a channel wins across desktops", () => {
    const book = (device: string, channels: BookEntry[]): ChannelBook => ({ kind: "kiwi-channel-book", v: 1, person: "p", device, at: 0, channels });
    const joined: BookEntry = { room: roomA, at: 10, code: a, label: "a" };
    const leftLater: BookEntry = { room: roomA, at: 20, left: true };
    expect(followBooks([book("d1", [joined]), book("d2", [leftLater])]).get(roomA)).toEqual(leftLater);
    expect(followBooks([book("d1", [{ ...joined, at: 30 }]), book("d2", [leftLater])]).get(roomA)).toEqual({ ...joined, at: 30 });
    expect(followBooks([book("d1", [{ ...joined, at: 20 }]), book("d2", [leftLater])]).get(roomA)).toEqual({ ...joined, at: 20 });
  });
});
