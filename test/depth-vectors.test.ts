import { expect, test } from "bun:test";
import { openRow, packEnvelope } from "@kiwi/core/cache-row.ts";
import { Channel } from "@kiwi/core/client.ts";
import { open, seal } from "@kiwi/core/crypto.ts";
import { generateIdentity, sign, verify } from "@kiwi/core/identity.ts";
import { openLetter } from "@kiwi/core/private-room.ts";
import { malformationOf, wellFormed } from "@kiwi/core/protocol-checks.ts";
import type { Envelope } from "@kiwi/core/protocol.ts";
import v from "../rust/kiwi-core/vectors/depth.json";
import { runAgent } from "../src/agent.ts";

const TOO_DEEP = "it is nested too deeply";

test("a message nested too deeply is refused, also inside a letter", async () => {
  for (const c of v.cases) {
    const p = c.letter ? await openLetter(v.room, { ...c.letter, iv: c.iv, ct: c.ct }, v.key) : await open(v.key, v.room, c.iv, c.ct);
    expect([c.name, malformationOf(p), wellFormed(p) && (await verify(p))]).toEqual([c.name, c.want ? null : TOO_DEEP, c.want]);
  }
});

async function channel() {
  const me = await generateIdentity("mac");
  return new Channel({ roomId: v.room, ownerPk: me.pk, ownerXpk: me.xpk ?? "", epoch: 0, keys: { "0": v.key } }, "http://127.0.0.1:1", me);
}

test("such a message counts as arrived and malformed, and nothing waits for it", async () => {
  const ch = await channel();
  const cases = v.cases.filter((c) => !c.letter);
  for (const [i, c] of cases.entries()) {
    const env: Envelope = { seq: i + 1, ts: 1, e: 0, iv: c.iv, ct: c.ct };
    const m = await runAgent(ch.fx.decrypt(env));
    expect([c.name, m?.seq ?? null, ch.dropped(env.seq), ch.unopened.has(env.seq)]).toEqual([c.name, c.want ? env.seq : null, !c.want, false]);
    const row = await openRow(await packEnvelope(v.key, v.room, 0, env), v.room, { "0": v.key });
    expect(row).toMatchObject(c.want ? { seq: env.seq, body: "hi" } : { seq: env.seq, unread: true });
  }
});

test("a letter in a private room that is nested too deeply counts as malformed as well", async () => {
  const ch = await channel();
  (ch as unknown as { core: { roomKeys: Map<string, string> } }).core.roomKeys.set("r1/1", v.key);
  const letters = v.cases.filter((c) => c.letter);
  for (const [i, c] of letters.entries()) {
    const outer = await sign(await generateIdentity("wren"), {
      v: 1 as const,
      id: "o1",
      from: "wren",
      kind: "event" as const,
      body: "",
      ts: 1,
      ev: { op: "room.msg" as const, room: "r1", n: 1, iv: c.iv, ct: c.ct },
    });
    const env: Envelope = { seq: i + 1, ts: 1, e: 0, ...(await seal(v.key, v.room, outer)) };
    await runAgent(ch.fx.decrypt(env));
    expect(c.want || ch.dropped(env.seq)).toBe(true);
  }
});
