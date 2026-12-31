import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";

import { ChannelGone } from "@kiwi/core/client/relay-errors.ts";
import { newRoomId } from "@kiwi/core/crypto.ts";
import { encodeJoinCode, ownerFingerprint } from "@kiwi/core/join-code.ts";
import { generateIdentity } from "@kiwi/core/identity.ts";
import { omit } from "@kiwi/core/omit.ts";
import type { ChannelIdentityView, ChannelOps } from "../../../desktop/src/bridge.ts";

const disk = new Map<string, string>();
const dev = process.env.DEV;
process.env.DEV = "true";
const before = { localStorage: globalThis.localStorage, window: globalThis.window };
Object.assign(globalThis, {
  window: new EventTarget(),
  localStorage: { getItem: (k: string) => disk.get(k) ?? null, setItem: (k: string, v: string) => void disk.set(k, v), removeItem: (k: string) => void disk.delete(k) },
});
afterAll(() => {
  Object.assign(globalThis, before);
  if (dev === undefined) delete process.env.DEV;
  else process.env.DEV = dev;
});

const { readLocal, writeLocal } = await import("@kiwi/secrets/local-store.ts");
const { ChannelLink } = await import("./channel-ops.ts");
const { ChannelStore } = await import("./channel-store.ts");
const { keptWhenLost, loadMember } = await import("./store.ts");
const secrets = await import("@kiwi/secrets/secrets.ts");

beforeEach(() => void writeLocal({ channels: [], aside: [] }));

async function hold(owned: boolean, closing?: true) {
  const me = await generateIdentity("me");
  const ownerPk = owned ? me.pk : (await generateIdentity("ada")).pk;
  const roomId = newRoomId();
  const code = encodeJoinCode({ roomId, ownerFp: await ownerFingerprint(ownerPk) });
  const seat: ChannelIdentityView = {
    label: "away",
    pk: me.pk,
    sk: me.sk,
    code,
    roomId,
    access: { roomId, ownerPk, ownerXpk: "x", epoch: 0, keys: { "0": "made-up" } },
    ...(closing ? { closing } : {}),
  };
  writeLocal({ channels: [seat] });
  return { code, roomId, me, ownerPk };
}

async function hears(why: "closed" | "removed", h: Awaited<ReturnType<typeof hold>>) {
  const ops = {
    call: async () => {
      throw new ChannelGone(why);
    },
    follow: () => () => {},
    presence: async () => {},
    openKept: async () => null,
    keep: async () => null,
    nudge: () => {},
  } as unknown as ChannelOps;
  const link = new ChannelLink(h.code, h.roomId, h.me.pk, h.ownerPk, ops);
  const store = new ChannelStore(loadMember(h.code)!, undefined, { link, lend: () => ({ emit: () => {}, release: () => {} }) });
  const stop = store.open();
  for (let i = 0; i < 500 && !store.handle.value.gone; i++) await Bun.sleep(2);
  await Bun.sleep(20);
  const said = store.handle.value.gone;
  stop();
  expect(said).toBe(why);
  return readLocal().channels.map((c) => c.code);
}

describe("a channel the relay no longer has", () => {
  test("stays with its key on the owner's app, which never asked for that", async () => {
    const h = await hold(true);
    expect(await hears("closed", h)).toEqual([h.code]);
  });

  test("stays on the owner's app too when a server says they were removed, even after a wish to delete: nobody can remove the owner", async () => {
    const h = await hold(true, true);
    expect(await hears("removed", h)).toEqual([h.code]);
  });

  test("stays on an owner's app that can't set channels aside", async () => {
    const h = await hold(true);
    const shown = secrets.secrets();
    const older = spyOn(secrets, "secrets").mockReturnValue(omit(shown, "aside"));
    expect(keptWhenLost(h.code, "closed")).toBe(true);
    older.mockRestore();
  });

  test("goes by itself on a member's app, as when the owner deletes it", async () => {
    expect(await hears("closed", await hold(false))).toEqual([]);
  });

  test("goes by itself when the owner had asked for its deletion", async () => {
    expect(await hears("closed", await hold(true, true))).toEqual([]);
  });

  test("goes when the relay says this member was removed", async () => {
    expect(await hears("removed", await hold(false))).toEqual([]);
  });
});
