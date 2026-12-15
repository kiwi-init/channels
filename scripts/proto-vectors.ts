// Writes rust/kiwi-proto/vectors/vectors.json: inputs and outputs of the
// TypeScript protocol, crypto and doc code, which the Rust kiwi-proto crate
// must reproduce byte for byte (test/proto-vectors.test.ts checks this file
// still matches TypeScript; `cargo test -p kiwi-proto` checks Rust).
//
//   bun scripts/proto-vectors.ts
//
// Random parts (keys, IVs, ephemeral keys) come out different on every run;
// the checks only rely on what each vector records.

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import * as Y from "yjs";
import { signRequest } from "@kiwi/core/auth.ts";
import { b64url, encodeJoinCode, newChannelKey, newRoomId, ownerFingerprint, seal, sealBlob, sealBytes, sealTo, sealWith, slotId, toBase64 } from "@kiwi/core/crypto.ts";
import { blocksOf, newBlock, appendToBlock, markSent, markPosted, markBack } from "@kiwi/core/doc/blocks.ts";
import { raiseWriterFloor, writerFloor } from "@kiwi/core/doc/level.ts";
import { canonical, generateIdentity, sign, signText, type Identity } from "@kiwi/core/identity.ts";
import { commitTo, joinCheckCode, joinNonce, ownerNonceStatement, signedJoinNonce } from "@kiwi/core/sas.ts";

const enc = new TextEncoder();
const out = join(import.meta.dir, "..", "rust", "kiwi-proto", "vectors", "vectors.json");

const hex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

/** Run `f` with crypto.getRandomValues returning `bytes` once (to record which IV a seal used). */
async function withRandom<T>(bytes: Uint8Array, f: () => Promise<T>): Promise<T> {
  const real = crypto.getRandomValues.bind(crypto);
  let used = false;
  crypto.getRandomValues = (<A extends ArrayBufferView | null>(a: A): A => {
    if (!used && a && a.byteLength === bytes.length) {
      used = true;
      new Uint8Array(a.buffer, a.byteOffset, a.byteLength).set(bytes);
      return a;
    }
    return real(a as never) as A;
  }) as typeof crypto.getRandomValues;
  try {
    return await f();
  } finally {
    crypto.getRandomValues = real;
  }
}

const rand = (n: number) => crypto.getRandomValues(new Uint8Array(n));

const ids: Identity[] = [await generateIdentity("ann"), await generateIdentity("bob")];
const [ann, bob] = ids as [Identity, Identity];

// ---------- base64 ----------
const b64 = [new Uint8Array(0), Uint8Array.of(0), Uint8Array.of(0xff, 0xfe), Uint8Array.of(1, 2, 3), rand(31), rand(64)].map((b) => ({ hex: hex(b), b64url: b64url(b), base64: toBase64(b) }));

// ---------- JSON ----------
const jsonTexts = [
  `{"b":1,"a":[true,false,null],"c":{"z":"x","y":0.5}}`,
  `[1e21,1e20,123456789012345680000,1e-7,0.000001,0.1,-0,5e-324,1.7976931348623157e308,9007199254740993,-12.5,100,2.5e-10,1.5e300]`,
  `{"s":"tab\\tnl\\ncr\\r\\u0001\\u001f\\u007f quote\\" back\\\\ slash/ \\u2028 é 😀"}`,
  `{"\\ue000":1,"😀":2,"a":3,"B":4,"":5,"aa":6}`,
  `{"n":{"deep":[{"y":1,"x":2}]},"e":[],"o":{}}`,
];
const json = jsonTexts.map((text) => {
  const v = JSON.parse(text);
  return { text, stringify: JSON.stringify(v), canonical: canonical(v) };
});

// ---------- AES-GCM ----------
const key = newChannelKey();
const room = newRoomId();
const small = { v: 1, id: "m1", from: "ann", kind: "msg", body: "hello", ts: 1700000000000 };
const big = { v: 1, id: "m2", from: "ann", kind: "msg", body: "lorem ipsum ".repeat(200), ts: 1700000000001 };
const sealCases = [];
for (const [payload, pack] of [
  [small, false],
  [small, true],
  [big, false],
  [big, true],
] as const) {
  const iv = rand(12);
  const box = await withRandom(iv, () => seal(key, room, payload, { pack }));
  sealCases.push({ key, room, payload, pack, ...box });
}

const bytesCases = [];
for (const data of [enc.encode("raw bytes"), rand(100)]) {
  const ad = `kiwi-doc\n${room}\nthread`;
  const iv = rand(12);
  bytesCases.push({ key, ad, data: b64url(data), ...(await withRandom(iv, () => sealBytes(key, new Uint8Array(data), ad))) });
}

const withCases = [];
for (const data of ["member record", JSON.stringify({ name: "ann", n: 1 })]) {
  const ad = `mc/member\n${room}`;
  const iv = rand(12);
  withCases.push({ key, ad, data, box: await withRandom(iv, () => sealWith(key, data, ad)) });
}

const slots = await Promise.all(["listen", "a:b", "ünï"].map(async (name) => ({ key, room, name, id: await slotId(key, room, name) })));

const blobRaw = rand(300);
const blob = await sealBlob(blobRaw);
const blobs = [{ raw: b64url(blobRaw), id: blob.id, key: blob.key, blob: b64url(blob.blob) }];

// ---------- X25519 boxes ----------
const boxes = [];
for (const [to, info, data] of [
  [ann, "mc/box", key],
  [bob, `mc/key\n${room}\n3`, newChannelKey()],
  [ann, "kiwi-machine-ask", JSON.stringify({ hi: "there" })],
] as const) {
  boxes.push({ to: to.name, info, data, box: await sealTo(to.xpk!, data, info) });
}

// ---------- membership ----------
const joinCodes = await Promise.all(
  ids.map(async (id) => {
    const r = newRoomId();
    const fp = await ownerFingerprint(id.pk);
    return { roomId: r, ownerPk: id.pk, ownerFp: fp, code: encodeJoinCode({ roomId: r, ownerFp: fp }) };
  }),
);

// ---------- signatures ----------
const texts = await Promise.all(["", "hello", `mc-auth\n${room}\nGET\n/x\n1\nabc`, "ünïcödé 😀"].map(async (text) => ({ by: "ann", text, sig: await signText(ann, text) })));
const objects = [small, { b: [1, { y: 2, x: 1 }], a: "z", sig: "old", pk: "old" }, { nested: { "😀": 1, "": 2 }, n: 1e21, f: 0.1 }];
const signed = await Promise.all(
  objects.map(async (obj) => {
    const s = await sign(ann, obj);
    return { by: "ann", obj, signed: s, canonical: canonical({ ...s, sig: undefined }), json: JSON.stringify(s) };
  }),
);

const realNow = Date.now;
const auth = [];
for (const [method, path, body, ts] of [
  ["GET", "/rooms/x/ws", "", 1700000000000],
  ["post", "/rooms/x/messages", JSON.stringify({ a: 1 }), 1700000001234],
] as const) {
  Date.now = () => ts;
  try {
    auth.push({ by: "bob", room, method, path, body, ts, token: await signRequest(bob, room, method, path, body) });
  } finally {
    Date.now = realNow;
  }
}

const nonce = await joinNonce(bob, room);
const commit = await commitTo(room, bob.pk, nonce);
const statement = ownerNonceStatement(room, bob.pk, commit);
const ownerNonce = await signText(ann, statement);
const sas = { joiner: "bob", owner: "ann", room, nonce, signedNonce: await signedJoinNonce(bob, room), commit, statement, ownerNonce, code: await joinCheckCode(room, bob.pk, ownerNonce, nonce) };

// ---------- docs ----------
const doc = new Y.Doc();
doc.clientID = 4242;
const first = newBlock(doc, "text", "ann", "first line\nsecond line", 1700000000000);
const second = newBlock(doc, "agent", "bob", "", 1700000000500);
appendToBlock(doc, second.id, "streamed");
appendToBlock(doc, second.id, " more\nnext");
markSent(doc, first.id);
markPosted(doc, second.id);
const third = newBlock(doc, "comment", "ann", "given back", 1700000001000);
markBack(doc, third.id);
raiseWriterFloor(doc, 3);
const update = Y.encodeStateAsUpdate(doc);
const th = b64url(rand(16));
const signedUpdate = await sign(ann, { th, u: b64url(update) });
const docAd = `kiwi-doc\n${room}\n${th}`;
const docIv = rand(12);
const sealedUpdate = await withRandom(docIv, () => sealBytes(key, enc.encode(JSON.stringify(signedUpdate)), docAd));
const awareAd = `kiwi-doc-aware\n${room}\n${th}`;
const aware = { u: b64url(Uint8Array.of(1, 2, 3, 4)), box: "~" + (await sealWith(key, b64url(Uint8Array.of(1, 2, 3, 4)), awareAd)) };
const docs = { by: "ann", key, room, th, update: b64url(update), blocks: blocksOf(doc), writerFloor: writerFloor(doc), signed: signedUpdate, ...sealedUpdate, aware };

// ---------- frames ----------
const frames = {
  server: [
    { t: "msg", seq: 7, ts: 1700000000000, iv: "aXY", ct: "Y3Q", e: 2 },
    { t: "msg", seq: 8, ts: 1700000000001, iv: "aXY", ct: "Y3Q", occ: "o1" },
    { t: "eph", iv: "aXY", ct: "Y3Q" },
    { t: "ready", head: 12, more: false },
    { t: "ack", id: "x", seq: 9, ts: 1700000000002, compact: true },
    { t: "err", error: "nope", id: "x", tag: "TooMany", retryAfter: 3 },
    { t: "roster" },
    { t: "epoch", epoch: 4 },
    { t: "request" },
    { t: "info" },
    { t: "read", pk: ann.pk, seq: 5, at: 1700000000003 },
    { t: "reads", reads: [{ pk: bob.pk, seq: 1, at: 2 }] },
    { t: "page" },
    { t: "head", seq: 3, ts: 4 },
    { t: "doc", th, dseq: 1, ts: 5, iv: "aXY", ct: "Y3Q", e: 1, snap: true },
    { t: "doc.ready", th, head: 2 },
    { t: "checkpoint", occurrence: "occ", due: 1700000000004 },
  ],
  client: [
    { t: "send", id: "s1", iv: "aXY", ct: "Y3Q", e: 1, cid: "c", wake: ["bob"] },
    { t: "send", id: "s2", iv: "aXY", ct: "Y3Q" },
    { t: "eph", iv: "aXY", ct: "Y3Q" },
    { t: "read", seq: 3 },
    { t: "more", since: 10 },
    { t: "doc", id: "d1", th, iv: "aXY", ct: "Y3Q", e: 2 },
    { t: "doc.snap", id: "d2", th, upto: 4, iv: "aXY", ct: "Y3Q" },
    { t: "doc.sub", th, since: 0 },
    { t: "doc.unsub", th },
  ],
};

const vectors = {
  note: "Generated by scripts/proto-vectors.ts from packages/core. Do not edit by hand.",
  identities: ids,
  b64,
  json,
  seal: sealCases,
  sealBytes: bytesCases,
  sealWith: withCases,
  slots,
  blobs,
  boxes,
  joinCodes,
  texts,
  signed,
  auth,
  sas,
  docs,
  frames,
};

mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(vectors, null, 2) + "\n");
console.log(`wrote ${out}`);
