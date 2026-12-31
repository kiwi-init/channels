// The Rust kiwi-proto crate must speak the TypeScript wire byte for byte.
// rust/kiwi-proto/vectors/vectors.json is written from this code by
// scripts/proto-vectors.ts; this test checks TypeScript still produces it.
// rust/kiwi-proto/vectors/from-rust.json is written by the Rust crate; this
// test checks TypeScript opens and verifies everything in it.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as Y from "yjs";
import { signRequest, verifyRequest } from "@kiwi/core/auth.ts";
import { open, openBlob, openBytes, openFrom, openWith, seal, sealBytes, sealWith, slotId, toBase64 } from "@kiwi/core/crypto.ts";
import { decodeJoinCode, encodeJoinCode, ownerFingerprint } from "@kiwi/core/join-code.ts";
import { b64url, fromB64url } from "@kiwi/core/bytes.ts";
import { blocksOf } from "@kiwi/core/doc/blocks.ts";
import { writerFloor } from "@kiwi/core/doc/level.ts";
import { canonical, sign, signText, verify, verifyText, type Identity } from "@kiwi/core/identity.ts";
import { enrollDigits, enrollMailbox } from "@kiwi/core/enroll.ts";
import { personFingerprint } from "@kiwi/core/fingerprint.ts";
import { knownOp, malformationOf, wellFormedEvent } from "@kiwi/core/protocol-checks.ts";
import { commitTo, joinCheckCode, joinNonce, ownerNonceStatement, signedJoinNonce } from "@kiwi/core/sas.ts";

const dir = join(import.meta.dir, "..", "rust", "kiwi-proto", "vectors");
// Vectors are plain JSON, read by shape: every lookup is checked by the expect() that uses it.
type Any = Parameters<typeof JSON.stringify>[0];
const v: Any = JSON.parse(readFileSync(join(dir, "vectors.json"), "utf8"));
const r: Any = JSON.parse(readFileSync(join(dir, "from-rust.json"), "utf8"));

const ids: Identity[] = v.identities;
const who = (name: string): Identity => ids.find((i) => i.name === name)!;
const hex = (h: string) => Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16));

async function withIv<T>(iv: string, f: () => Promise<T>): Promise<T> {
  const bytes = fromB64url(iv);
  const real = crypto.getRandomValues.bind(crypto);
  crypto.getRandomValues = (<A extends ArrayBufferView | null>(a: A): A => {
    if (a && a.byteLength === bytes.length) {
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

describe("vectors.json is still what TypeScript writes", () => {
  test("base64 and JSON", () => {
    for (const c of v.b64) {
      expect(b64url(hex(c.hex))).toBe(c.b64url);
      expect(toBase64(hex(c.hex))).toBe(c.base64);
    }
    for (const c of v.json) {
      expect(JSON.stringify(JSON.parse(c.text))).toBe(c.stringify);
      expect(canonical(JSON.parse(c.text))).toBe(c.canonical);
    }
  });

  test("AES-GCM, slots, blobs, boxes", async () => {
    for (const c of v.seal) {
      expect(await open(c.key, c.room, c.iv, c.ct)).toEqual(c.payload);
      expect((await withIv(c.iv, () => seal(c.key, c.room, c.payload, { pack: c.pack }))).ct).toBe(c.ct);
    }
    for (const c of v.sealBytes) expect((await withIv(c.iv, () => sealBytes(c.key, fromB64url(c.data), c.ad))).ct).toBe(c.ct);
    for (const c of v.sealWith) expect(await withIv(c.box.split(".")[0], () => sealWith(c.key, c.data, c.ad))).toBe(c.box);
    for (const c of v.slots) expect(await slotId(c.key, c.room, c.name)).toBe(c.id);
    for (const c of v.blobs) expect(b64url((await openBlob(c, fromB64url(c.blob)))!)).toBe(c.raw);
    for (const c of v.boxes) expect(await openFrom(who(c.to).xsk!, c.box, c.info)).toBe(c.data);
    for (const c of v.joinCodes) {
      expect(await ownerFingerprint(c.ownerPk)).toBe(c.ownerFp);
      expect(encodeJoinCode({ roomId: c.roomId, ownerFp: c.ownerFp })).toBe(c.code);
    }
  });

  test("a computer enrolling with an app: digits, key and mailbox", async () => {
    const { cases }: Any = JSON.parse(readFileSync(join(dir, "enroll.json"), "utf8"));
    expect(cases).toHaveLength(3);
    for (const c of cases) {
      expect(await enrollDigits(c.ask, c.answer, c.nonce)).toBe(c.digits);
      expect(await personFingerprint(c.app.pk)).toBe(c.fingerprint);
      const relay = Object.assign(async () => Response.json({ box: c.box }), { preconnect: fetch.preconnect });
      const mailbox = await enrollMailbox("http://127.0.0.1:9", c.asker, { id: c.id, at: c.ask.at, ask: c.ask, answer: c.answer, reveal: { nonce: c.nonce, at: 0 } }, relay);
      expect(mailbox.id).toBe(c.mailbox);
      expect(JSON.stringify(await mailbox.get(c.slot))).toBe(c.text);
    }
  });

  test("signatures, requests, join check", async () => {
    for (const c of v.texts) expect(await signText(who(c.by), c.text)).toBe(c.sig);
    for (const c of v.signed) expect(JSON.stringify(await sign(who(c.by), c.obj))).toBe(c.json);
    const realNow = Date.now;
    for (const c of v.auth) {
      Date.now = () => c.ts;
      try {
        expect(await signRequest(who(c.by), c.room, c.method, c.path, c.body)).toBe(c.token);
      } finally {
        Date.now = realNow;
      }
    }
    const s = v.sas;
    expect(await joinNonce(who(s.joiner), s.room)).toBe(s.nonce);
    expect(await signedJoinNonce(who(s.joiner), s.room)).toBe(s.signedNonce);
    expect(await commitTo(s.room, who(s.joiner).pk, s.nonce)).toBe(s.commit);
    expect(ownerNonceStatement(s.room, who(s.joiner).pk, s.commit)).toBe(s.statement);
    expect(await joinCheckCode(s.room, who(s.joiner).pk, s.ownerNonce, s.nonce)).toBe(s.code);
  });

  test("docs", async () => {
    const c = v.docs;
    const doc = new Y.Doc();
    Y.applyUpdate(doc, fromB64url(c.update));
    expect(blocksOf(doc)).toEqual(c.blocks);
    expect(writerFloor(doc)).toBe(c.writerFloor);
    expect((await withIv(c.iv, () => sealBytes(c.key, new TextEncoder().encode(JSON.stringify(c.signed)), `kiwi-doc\n${c.room}\n${c.th}`))).ct).toBe(c.ct);
  });
});

test("events and payloads are what protocol.ts accepts", () => {
  for (const op of v.knownOps) expect(knownOp(op)).toBe(true);
  for (const e of v.events) expect(wellFormedEvent(e)).toBe(true);
  for (const e of v.newer) expect(knownOp(e.op)).toBe(false);
  for (const e of v.notEvents) expect(wellFormedEvent(e)).toBe(false);
  for (const p of v.payloads) expect(malformationOf(p)).toBeNull();
});

describe("TypeScript opens what Rust writes (from-rust.json)", () => {
  const carol: Identity = r.identity;

  test("AES-GCM, slots, blobs, boxes, join codes", async () => {
    for (const c of r.seal) expect(await open(r.key, r.room, c.iv, c.ct)).toEqual(c.payload);
    const b = r.sealBytes;
    expect(b64url((await openBytes(r.key, b.box.iv, b.box.ct, b.ad))!)).toBe(b.data);
    expect(await openWith(r.key, r.sealWith.box, r.sealWith.ad)).toBe(r.sealWith.data);
    expect(await slotId(r.key, r.room, r.slot.name)).toBe(r.slot.id);
    expect(await openFrom(who(r.box.to).xsk!, r.box.box, r.box.info)).toBe(r.box.data);
    expect(b64url((await openBlob(r.blob, fromB64url(r.blob.blob)))!)).toBe(r.blob.raw);
    expect(decodeJoinCode(r.joinCode)).toEqual({ roomId: r.room, ownerFp: await ownerFingerprint(carol.pk) });
  });

  test("signatures, requests, join check", async () => {
    expect(await verifyText(carol.pk, r.text.sig, r.text.text)).toBe(true);
    expect(await signText(carol, r.text.text)).toBe(r.text.sig);
    expect(await verify(r.signed)).toBe(true);
    const obj = { ...r.signed };
    delete obj.pk;
    delete obj.sig;
    expect(JSON.stringify(await sign(carol, obj))).toBe(JSON.stringify(r.signed));
    const a = r.auth;
    expect(await verifyRequest(a.token, r.room, a.method, a.path, a.body, a.ts + 1000)).toBe(carol.pk);
    const s = r.sas;
    expect(await joinNonce(carol, r.room)).toBe(s.nonce);
    expect(await commitTo(r.room, carol.pk, s.nonce)).toBe(s.commit);
    expect(await verifyText(who(s.owner).pk, s.ownerNonce, ownerNonceStatement(r.room, carol.pk, s.commit))).toBe(true);
    expect(await joinCheckCode(r.room, carol.pk, s.ownerNonce, s.nonce)).toBe(s.code);
  });

  test("docs", async () => {
    const c = r.doc;
    const doc = new Y.Doc();
    Y.applyUpdate(doc, fromB64url(c.update));
    expect(blocksOf(doc)).toEqual(c.blocks);
    expect(writerFloor(doc)).toBe(c.writerFloor);
    const plain = await openBytes(r.key, c.sealed.iv, c.sealed.ct, `kiwi-doc\n${r.room}\n${c.th}`);
    const body = JSON.parse(new TextDecoder().decode(plain!));
    expect(body.th).toBe(c.th);
    expect(body.u).toBe(c.update);
    expect(body.pk).toBe(carol.pk);
    expect(await verify(body)).toBe(true);
  });
});
