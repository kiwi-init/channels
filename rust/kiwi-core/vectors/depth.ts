import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { newChannelKey, newRoomId, sealBytes } from "../../../packages/core/src/crypto.ts";
import { canonical, generateIdentity, signText } from "../../../packages/core/src/identity.ts";

const room = newRoomId();
const key = newChannelKey();
const wren = await generateIdentity("wren");

const sealed = (text: string, ad: string) => sealBytes(key, new TextEncoder().encode(text), ad);
const nested = (levels: number): string => (levels > 0 ? (levels % 2 ? `[${nested(levels - 1)}]` : `{"a":${nested(levels - 1)}}`) : "1");
const later = (depth: number): string => `"later":${nested(depth - 1)}`;

async function signed(extra: object): Promise<string> {
  const unsigned = { v: 1, id: "m1", from: "wren", ts: 1_700_000_000_000, ...extra, pk: wren.pk };
  return JSON.stringify({ ...unsigned, sig: await signText(wren, canonical(unsigned)) });
}

const message = (depth: number, body = "hi") => signed({ kind: "msg", body, later: JSON.parse(nested(depth - 1)) as unknown });
const repeated = async (first: number, last: number) => (await message(last)).replace('"later":', `${later(first)},"later":`);

const texts: [name: string, want: boolean, text: string][] = [];
for (const depth of [2, 126, 127, 128, 1_000]) texts.push([`${depth} levels`, depth <= 127, await message(depth)]);
for (const depth of [127, 128]) texts.push([`${depth} levels and half a character`, depth <= 127, await message(depth, "hi\ud83d")]);
for (const [first, last] of [
  [127, 2],
  [128, 2],
  [2, 127],
  [2, 128],
] as const)
  texts.push([`a repeated name, ${first} levels and then ${last}`, Math.max(first, last) <= 127, await repeated(first, last)]);

const number = async (text: string) => (await signed({ kind: "msg", body: "hi", later: "NUMBER" })).replace('"NUMBER"', text);
for (const [name, text] of [
  ["1e400", "1e400"],
  ["-1e400", "-1e400"],
  ["1.5E+400", "1.5E+400"],
  ["400 digits", "9".repeat(400)],
  ["250 digits and an exponent of 70", `${"9".repeat(250)}e70`],
  ["just past the largest", "1.7976931348623159e308"],
] as const)
  texts.push([`a number too large, ${name}`, false, await number(text)]);
texts.push(["a number too large, replaced by a later value", false, (await signed({ kind: "msg", body: "hi", later: 1 })).replace('"later":', '"later":1e400,"later":')]);
for (const [name, later] of [
  ["1e308", 1e308],
  ["the largest", Number.MAX_VALUE],
  ["1e400 inside quotes", 'x"1e400'],
  ["400 digits inside quotes", "9".repeat(400)],
] as const)
  texts.push([`fine, ${name}`, true, await signed({ kind: "msg", body: "hi", later })]);
for (const [name, text, value] of [
  ["zero with a large exponent", "0e400", 0],
  ["a very small number", "1e-400", 0],
] as const)
  texts.push([`fine, ${name}`, true, (await signed({ kind: "msg", body: "hi", later: value })).replace('"later":0', `"later":${text}`)]);

const cases: object[] = [];
for (const [name, want, text] of texts) {
  const letter = { room: "r1", n: 1, ...(await sealed(text, `${room}/room/r1/1`)) };
  const outer = await signed({ kind: "event", body: "", ev: { op: "room.msg", ...letter } });
  cases.push({ name, want, message: await sealed(text, room), letter, outer: await sealed(outer, room) });
}

writeFileSync(join(import.meta.dir, "depth.json"), JSON.stringify({ room, key, cases }, null, 1) + "\n");
