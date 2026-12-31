// A phone's answer, against a real local relay.

import { afterAll, afterEach, beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateIdentity } from "@kiwi/core/identity.ts";
import type { Message } from "@kiwi/core/protocol.ts";
import type { ChannelIdentityView } from "../desktop/src/bridge.ts";
import { Keyring } from "../desktop/src/keyring.ts";
import { Room } from "../ios/engine/room.ts";
import type { RoomView } from "../ios/engine/wire.ts";
import { startRelay } from "../src/relay/bun.ts";
import { memoryBudget } from "./check.ts";
import { joinPerson, setupChannel, type OwnerSetup } from "./owner.ts";

setDefaultTimeout(60_000);

const picture = { name: "photo-1.jpg", mime: "image/jpeg", data: Buffer.from("a picture").toString("base64") };
const dataDir = mkdtempSync(join(tmpdir(), "kiwi-phone-answer-"));
let server: ReturnType<typeof startRelay>;
let s: OwnerSetup;
let ana: Awaited<ReturnType<typeof joinPerson>>;
let phone: Phone;

interface Phone {
  room: Room;
  view: () => RoomView;
}

const until = async (done: () => boolean): Promise<void> => {
  const end = Date.now() + 10_000;
  while (!done() && Date.now() < end) await Bun.sleep(25);
  expect(done()).toBe(true);
};

async function openPhone(): Promise<Phone> {
  const seat: ChannelIdentityView = { ...s.owner, label: "human", idName: "human", name: "general", code: s.code, roomId: s.roomId, access: s.access };
  const ring = new Keyring({
    relay: () => s.relay,
    seats: () => [seat],
    save: async () => {},
    access: async () => {},
    forget: async () => {},
    settle: async () => false,
    prove: async () => null,
    person: () => s.person.pk,
    githubToken: async () => null,
    mine: () => null,
    budget: memoryBudget(),
  });
  let shown: RoomView | null = null;
  const room = new Room(ring, seat, { emit: (view) => void (shown = view), lost: () => {}, person: () => null, log: () => {}, devices: () => {} });
  await room.start();
  const view = (): RoomView => {
    if (!shown) throw new Error("nothing shown yet");
    return shown;
  };
  await until(() => shown !== null);
  return { room, view };
}

const mine = async (): Promise<Message[]> => (await s.ownerCh.history(0)).messages.filter((m) => m.from === "human" && m.kind === "msg");

async function asksInARoom(): Promise<number> {
  const { name, pk, xpk } = ana.member;
  const id = await s.ownerCh.makeRoom("plans", [{ name, pk, xpk }]);
  await ana.ch.history(0);
  const seq = await ana.ch.send("which one?", { kind: "ask", to: ["human"], room: id });
  await until(() => phone.view().asks.some((a) => a.seq === seq));
  return seq;
}

beforeAll(() => {
  server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir, devNoRateLimits: true });
});

afterAll(() => {
  server.stop(true);
  rmSync(dataDir, { recursive: true, force: true });
});

beforeEach(async () => {
  s = await setupChannel(server.url.origin, { ownerName: "human" });
  ana = await joinPerson(s, "ana", await generateIdentity("Ana"));
  phone = await openPhone();
});

afterEach(() => phone.room.stop());

test("a picture goes with its answer", async () => {
  const seq = await asksInARoom();
  expect(phone.view().place).toBe("main");
  const asked = phone.view().asks.find((a) => a.seq === seq)!;
  expect(asked.place).toStartWith("room:");
  await phone.room.answer(seq, "this one", false, [picture]);
  await until(() => phone.view().asks.every((a) => a.seq !== seq));
  expect((await mine()).map((m) => [m.body, m.re, m.imgs?.length])).toEqual([["this one", [seq], 1]]);
  const shown = async (place: string) => {
    phone.room.open(place);
    await until(() => phone.view().place === place);
    return phone.view().messages.map((m) => [m.body, m.images]);
  };
  expect(await shown(asked.place!)).toEqual([
    ["which one?", 0],
    ["this one", 1],
  ]);
  expect((await shown("main")).filter(([, images]) => images !== 0)).toEqual([]);
});
