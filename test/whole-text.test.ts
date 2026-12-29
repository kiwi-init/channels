import { expect, test } from "bun:test";
import { newChannelKey, newRoomId, open, seal } from "@kiwi/core/crypto.ts";
import { canonical, generateIdentity, sign, verify } from "@kiwi/core/identity.ts";
import { makeRecord, readRecord, sealRecord } from "@kiwi/core/membership.ts";
import { cutText } from "@kiwi/core/whole-text.ts";

const halves: [given: string, sent: string][] = [
  ["a\ud83d", "a\ufffd"],
  ["\ude00b", "\ufffdb"],
  ["\ude00\ud83d", "\ufffd\ufffd"],
  ["\ud83d😀", "\ufffd😀"],
];

test.each(halves)("half a character is replaced before a message is signed and sealed: %j", async (given, sent) => {
  const id = await generateIdentity("wren");
  const [key, room] = [newChannelKey(), newRoomId()];
  const payload = { body: given, ev: { op: "task.add", title: given, needs: [given], [given]: 1, gone: undefined }, n: 0, none: null };
  const signed = await sign(id, payload);
  const { iv, ct } = await seal(key, room, signed);
  const got = await open(key, room, iv, ct);
  expect(got).toEqual({ body: sent, ev: { op: "task.add", title: sent, needs: [sent], [sent]: 1 }, n: 0, none: null, pk: id.pk, sig: signed.sig });
  expect(await verify(signed)).toBe(true);
  expect(payload.body).toBe(given);
  expect(payload.ev.needs).toEqual([given]);
});

test("a member record carries no half a character", async () => {
  const [owner, finch] = [await generateIdentity("wren"), await generateIdentity("finch")];
  const [key, room] = [newChannelKey(), newRoomId()];
  const record = await makeRecord(owner, room, { pk: finch.pk, xpk: finch.xpk!, name: "finch", kind: "agent", about: "a\ud83d" });
  const read = await readRecord(key, await sealRecord(key, record), room, finch.pk, owner.pk);
  expect(read?.member.about).toBe("a\ufffd");
});

test("whole text is signed as it is, also when it only spells out an escape", async () => {
  const id = await generateIdentity("wren");
  for (const body of ["a😀b", "héllo", "\\ud83d", "\ufffd"]) {
    const signed = await sign(id, { body });
    expect(signed.body).toBe(body);
    expect(await verify(signed)).toBe(true);
    expect(canonical(signed).includes(JSON.stringify(body))).toBe(true);
  }
});

const named = (fields: Record<string, number>) => fields;

test("of two field names that become the same, the later one stays", async () => {
  const id = await generateIdentity("wren");
  expect((await sign(id, { ev: named({ "\ud800": 1, "\ufffd": 2 }) })).ev).toEqual({ "\ufffd": 2 });
  expect((await sign(id, { ev: named({ "\ufffd": 2, "\ud800": 1 }) })).ev).toEqual({ "\ufffd": 1 });
});

test("a cut never goes through a character", () => {
  expect([0, 1, 2, 3, 4, 5, 9].map((n) => cutText("ab😀c", n))).toEqual(["", "a", "ab", "ab", "ab😀", "ab😀c", "ab😀c"]);
  expect(cutText("ab😀", 3)).toBe("ab");
  expect(cutText("", 3)).toBe("");
});
