import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { Channel } from "@kiwi/core/client.ts";
import { newRoomId } from "@kiwi/core/crypto.ts";
import { encodeJoinCode } from "@kiwi/core/join-code.ts";
import { generateIdentity } from "@kiwi/core/identity.ts";
import type { Member } from "@kiwi/core/membership.ts";
import { REQUEST_GONE } from "../../../desktop/src/seats.ts";
import { localOps } from "./channel-local.ts";
import { readLocal, writeLocal } from "./local-store.ts";

const globals = globalThis as { localStorage?: unknown; window?: unknown };
const before = { localStorage: globals.localStorage, window: globals.window };
const kept = new Map<string, string>();

beforeAll(() => {
  globals.localStorage = { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) };
  globals.window = { location: { search: "", origin: "https://page.example" } };
  process.env.DEV = "true";
});
afterAll(() => {
  Object.assign(globals, before);
  delete process.env.DEV;
});

async function lateApproval(meanwhile: "nothing" | "cancelled" | "replaced") {
  const id = await generateIdentity("Bo");
  const roomId = newRoomId();
  const code = encodeJoinCode({ roomId, ownerFp: "A".repeat(16) });
  const waiting = { label: "Bo", pk: id.pk, sk: id.sk, code, requestId: "first" };
  const newer = { ...waiting, requestId: "second" };
  writeLocal({ channels: [waiting] });
  const asked = Promise.withResolvers<void>();
  const members = Promise.withResolvers<Member[]>();
  const spies = [
    spyOn(Channel, "joinStatus").mockResolvedValue({ status: "approved", access: { roomId, ownerPk: "o", ownerXpk: "x", epoch: 0, keys: { "0": "made-up" } } }),
    spyOn(Channel.prototype, "members").mockImplementation(() => {
      asked.resolve();
      return members.promise;
    }),
  ];
  const late = localOps()
    .joinStatus(code)
    .then(
      ({ status }) => status as string,
      (e: Error) => e.message,
    );
  await asked.promise;
  if (meanwhile !== "nothing") writeLocal({ channels: meanwhile === "replaced" ? [newer] : [] });
  members.resolve([]);
  const said = await late;
  for (const spy of spies) spy.mockRestore();
  return { said, requests: readLocal().channels.map((c) => c.requestId ?? "joined") };
}

test("a late approval writes nothing over a request that was cancelled or replaced in another tab", async () => {
  expect(await lateApproval("cancelled")).toEqual({ said: REQUEST_GONE, requests: [] });
  expect(await lateApproval("replaced")).toEqual({ said: REQUEST_GONE, requests: ["second"] });
  expect(await lateApproval("nothing")).toEqual({ said: "in", requests: ["joined"] });
});
