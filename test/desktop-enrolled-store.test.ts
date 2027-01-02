import { expect, test } from "bun:test";
import { newRoomId } from "@kiwi/core/crypto.ts";
import { encodeJoinCode, ownerFingerprint } from "@kiwi/core/join-code.ts";
import { checkDevice, rootLink } from "@kiwi/core/devices.ts";
import { generateIdentity, withExchangeKey } from "@kiwi/core/identity.ts";
import { useHost } from "../desktop/src/host.ts";
import { answerKeys, type KeysAnswer } from "../desktop/src/keys-host.ts";
import { REQUEST_GONE } from "../desktop/src/seats.ts";
import { mutate, openStore, requirePerson, snapshot, store, type StoreFile } from "../desktop/src/store.ts";
import { fakeHost } from "./fake-host.ts";

const { host, told } = fakeHost();
useHost(host);

async function enrolledStore() {
  const person = await withExchangeKey(await generateIdentity("Jow"));
  const device = await withExchangeKey(await generateIdentity("studio"));
  const links = [await rootLink(person, { pk: device.pk, xpk: device.xpk!, label: "studio", os: "Linux", as: "desktop" })];
  const file: Partial<StoreFile> = { enrolled: { name: "Jow", pk: person.pk, xpk: person.xpk! }, device, deviceLinks: links };
  openStore({ where: () => "/data/kiwi-store.bin", load: () => ({ ok: true, file, resave: false }), save: () => {} });
  return { person, device };
}

const asked = (m: Parameters<typeof answerKeys>[0]) => new Promise<KeysAnswer>((done) => answerKeys(m, (extra) => done(extra ?? {})));

test("an enrolled desktop shows its person and proves joins with a device claim, not a person claim (T837)", async () => {
  const { person, device } = await enrolledStore();
  expect(snapshot().person).toEqual({ name: "Jow", pk: person.pk, xpk: person.xpk! });
  const roomId = newRoomId();
  const code = encodeJoinCode({ roomId, ownerFp: await ownerFingerprint(person.pk) });
  const member = await generateIdentity("jow");
  const { claim } = await asked({ type: "prove", id: 1, code, memberPk: member.pk });
  expect(claim?.person).toBeUndefined();
  expect(await checkDevice(claim?.device, roomId, member.pk)).toMatchObject({ person: person.pk, device: { device: device.pk, as: "desktop" } });
});

test("an enrolled desktop refuses what only the person key does, and still tells the keys process whose it is", async () => {
  const { person } = await enrolledStore();
  expect(() => requirePerson()).toThrow("signed in as one of your devices");
  mutate((s) => (s.computers = []));
  expect(told.at(-1)).toMatchObject({ type: "seats", person: person.pk });
});

test("the app holding the person key proves joins with its device claim too, never the person key's own (T899)", async () => {
  const person = await withExchangeKey(await generateIdentity("Jow"));
  const device = await withExchangeKey(await generateIdentity("desk"));
  const links = [await rootLink(person, { pk: device.pk, xpk: device.xpk!, label: "desk", os: "macOS", as: "desktop" })];
  const held = { name: "Jow", pk: person.pk, sk: person.sk, xpk: person.xpk!, xsk: person.xsk! };
  openStore({ where: () => "/data/kiwi-store.bin", load: () => ({ ok: true, file: { person: held, device, deviceLinks: links }, resave: false }), save: () => {} });
  const roomId = newRoomId();
  const code = encodeJoinCode({ roomId, ownerFp: await ownerFingerprint(person.pk) });
  const member = await generateIdentity("jow");
  const { claim } = await asked({ type: "prove", id: 2, code, memberPk: member.pk });
  expect(claim?.person).toBeUndefined();
  expect(await checkDevice(claim?.device, roomId, member.pk)).toMatchObject({ person: person.pk, device: { device: device.pk } });
  openStore({ where: () => "/data/kiwi-store.bin", load: () => ({ ok: true, file: { person: held }, resave: false }), save: () => {} });
  expect((await asked({ type: "prove", id: 3, code, memberPk: member.pk })).claim).toBeNull();
});

test("the app remembers a channel it left by its room only, and drops it once it is back in", async () => {
  const seat = { label: "Bo", pk: "pk", sk: "made-up", code: "mc2-left", roomId: "room", access: { roomId: "room", ownerPk: "o", ownerXpk: "x", epoch: 0, keys: { "0": "made-up" } } };
  openStore({ where: () => "/data/kiwi-store.bin", load: () => ({ ok: true, file: {}, resave: false }), save: () => {} });
  mutate((s) => (s.channels = [seat]));
  await asked({ type: "forget", id: 5, code: seat.code });
  expect(store.forgotten).toEqual(["room"]);
  expect(JSON.stringify(store)).not.toContain(seat.code);
  await asked({ type: "save", id: 6, entry: seat, approvedRequest: undefined });
  expect(store.forgotten).toEqual([]);
});

test("the app writes an approval only over the request it answers, whatever the keys process still believes", async () => {
  const waiting = { label: "Bo", pk: "pk", sk: "made-up", code: "mc2-late", requestId: "first" };
  const joined = { label: "Bo", pk: "pk", sk: "made-up", code: "mc2-late", roomId: "room", access: { roomId: "room", ownerPk: "o", ownerXpk: "x", epoch: 0, keys: { "0": "made-up" } } };
  const approve = async (channels: StoreFile["channels"]) => {
    openStore({ where: () => "/data/kiwi-store.bin", load: () => ({ ok: true, file: {}, resave: false }), save: () => {} });
    mutate((s) => (s.channels = channels));
    const { error } = await asked({ type: "save", id: 4, entry: joined, approvedRequest: "first" });
    return { error, channels: store.channels };
  };
  expect(await approve([])).toEqual({ error: REQUEST_GONE, channels: [] });
  const newer = [{ ...waiting, requestId: "second" }];
  expect(await approve(newer)).toEqual({ error: REQUEST_GONE, channels: newer });
  const otherKey = [{ ...waiting, pk: "other" }];
  expect(await approve(otherKey)).toEqual({ error: REQUEST_GONE, channels: otherKey });
  expect(await approve([waiting])).toEqual({ error: undefined, channels: [joined] });
});
