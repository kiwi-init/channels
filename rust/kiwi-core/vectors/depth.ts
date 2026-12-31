import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { newChannelKey, newRoomId, seal } from "../../../packages/core/src/crypto.ts";
import { generateIdentity, sign } from "../../../packages/core/src/identity.ts";

const room = newRoomId();
const key = newChannelKey();
const wren = await generateIdentity("wren");

const nested = (levels: number, inside: unknown): unknown => (levels > 0 ? nested(levels - 1, levels % 2 ? [inside] : { a: inside }) : inside);
const message = (depth: number) => sign(wren, { v: 1, id: "m1", from: "wren", kind: "msg", body: "hi", ts: 1_700_000_000_000, later: nested(depth - 1, 1) });

const cases: object[] = [];
for (const depth of [2, 126, 127, 128, 1_000]) {
  const want = depth <= 127;
  cases.push({ name: `message ${depth}`, want, ...(await seal(key, room, await message(depth))) });
  cases.push({ name: `letter ${depth}`, want, letter: { room: "r1", n: 1 }, ...(await seal(key, `${room}/room/r1/1`, await message(depth))) });
}

writeFileSync(join(import.meta.dir, "depth.json"), JSON.stringify({ room, key, cases }, null, 1) + "\n");
