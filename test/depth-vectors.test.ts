import { expect, test } from "bun:test";
import { openRow, packEnvelope, packRow } from "@kiwi/core/cache-row.ts";
import { Channel } from "@kiwi/core/client.ts";
import { open, openSent, sealBytes } from "@kiwi/core/crypto.ts";
import { generateIdentity, verify } from "@kiwi/core/identity.ts";
import { openLetter } from "@kiwi/core/private-room.ts";
import { malformationOf, wellFormed } from "@kiwi/core/protocol-checks.ts";
import type { Envelope } from "@kiwi/core/protocol.ts";
import v from "../rust/kiwi-core/vectors/depth.json";
import { runAgent } from "../src/agent.ts";

const KEYS = { "0": v.key };
const nested = (levels: number): string => "[".repeat(levels) + "]".repeat(levels);

test("a message only one parser takes is refused as it was sent, also inside a letter", async () => {
  for (const c of v.cases) {
    const read = async (p: unknown) => wellFormed(p) && (await verify(p));
    const { iv, ct } = c.message;
    expect([c.name, await read(await open(v.key, v.room, iv, ct)), await read(await openLetter(v.room, c.letter, v.key))]).toEqual([c.name, c.want, c.want]);
  }
});

test("a message built too deep is refused before it is sent", () => {
  const built = (depth: number) => ({ v: 1, id: "m1", from: "wren", kind: "msg", body: "hi", ts: 1, later: JSON.parse(nested(depth - 1)) as unknown });
  expect([malformationOf(built(127)), malformationOf(built(128))]).toEqual([null, "it is nested too deeply"]);
});

async function channel() {
  const me = await generateIdentity("mac");
  const ch = new Channel({ roomId: v.room, ownerPk: me.pk, ownerXpk: me.xpk ?? "", epoch: 0, keys: KEYS }, "http://127.0.0.1:1", me);
  (ch as unknown as { core: { roomKeys: Map<string, string> } }).core.roomKeys.set("r1/1", v.key);
  return ch;
}

test("such a message counts as arrived and malformed, a good one arrives, and both also inside a letter", async () => {
  const ch = await channel();
  const envelopes = v.cases.flatMap((c) => [
    { ...c.message, c, room: undefined },
    { ...c.outer, c, room: "r1" },
  ]);
  for (const [i, { iv, ct, c, room }] of envelopes.entries()) {
    const env: Envelope = { seq: i + 1, ts: 1, e: 0, iv, ct };
    const m = await runAgent(ch.fx.decrypt(env));
    const got = m && { body: m.body.replace("\ufffd", ""), ok: m.sigOk, room: m.room };
    expect([c.name, got, ch.dropped(env.seq), ch.unopened.has(env.seq)]).toEqual([c.name, c.want ? { body: "hi", ok: true, room } : null, !c.want, false]);
  }
});

test("a kept row reads the same message, up to the limit and not past it", async () => {
  const ch = await channel();
  for (const [i, c] of v.cases.entries()) {
    const env: Envelope = { seq: i + 1, ts: 1, e: 0, ...c.message };
    const row = await openRow(await packEnvelope(v.key, v.room, 0, env), v.room, KEYS);
    expect(row).toMatchObject(c.want ? { seq: env.seq, sigOk: true } : { seq: env.seq, unread: true });
    const m = await runAgent(ch.fx.decrypt(env));
    if (m) expect(await openRow(await packRow(v.key, v.room, 0, m), v.room, KEYS)).toMatchObject({ seq: env.seq, id: "m1" });
  }
});

test("only whole JSON is a refused message, whatever is wrong with it; anything else didn't open", async () => {
  const read = async (text: string) => openSent(v.key, v.room, ...(Object.values(await sealBytes(v.key, new TextEncoder().encode(text), v.room)) as [string, string]));
  for (const levels of [128, 1_000, 100_000]) expect(await read(nested(levels))).toEqual({ payload: null });
  for (const text of ["1e400", "[-1E+400]", `{"a":${"9".repeat(400)},"a":1}`]) expect(await read(text)).toEqual({ payload: null });
  for (const text of ["[".repeat(200), `${nested(200)}x`, "{", "[1e400", "1e400x"]) expect(await read(text)).toBeNull();
  const quoted = `\\"${nested(200)}`;
  expect(await read(JSON.stringify(quoted))).toEqual({ payload: quoted });
});
