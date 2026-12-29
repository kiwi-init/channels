import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { openBlob, fromBase64 } from "@kiwi/core/crypto.ts";
import { generateIdentity, verify, type Identity } from "@kiwi/core/identity.ts";
import { daemonSocketPath } from "../desktop/src/daemon-client.ts";
import { digestOf, forgetThisApp, leadReach, leadSend, leadTurns, leadWithdraw, signedInAgain } from "../desktop/src/lead-turns.ts";
import { store } from "../desktop/src/store.ts";

type Raw = ReturnType<typeof JSON.parse>;

const ROOM = "room-1";
const ASK = { room: ROOM, agent: "atlas", agentPk: "atlas-pk" };
const ID = "0123456789abcdef0123456789abcdef";

const was = { home: process.env["KIWI_HOME"], channels: store.channels, person: store.person, github: store.github };
let home = "";
let server: net.Server | null = null;
let asked: Raw[] = [];
let answers: Record<string, (r: Raw) => Raw | null> = {};
let me: Identity;
let person: Identity;

const hello = (): Raw => ({ ok: true, version: "1", machine: "mac-pk", mxpk: "x", certified: true, person: { pk: person.pk, name: "Jow" } });
const turnOf = (payload: Raw, more: Raw = {}): Raw => ({ id: payload.id, at: 5, payload, session: "waiting", copy: { state: "waiting" }, reply: null, ...more });
const of = (verb: string) => asked.filter((r) => r.verb === verb);

beforeEach(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "kiwi-turns-"));
  process.env["KIWI_HOME"] = home;
  me = await generateIdentity("jow");
  person = await generateIdentity("Jow");
  store.channels = [{ label: "channels", idName: "jow", pk: me.pk, sk: me.sk, roomId: ROOM }];
  store.person = { name: person.name, pk: person.pk, sk: person.sk, xpk: person.xpk!, xsk: person.xsk! } as typeof store.person;
  delete store.github;
  signedInAgain();
  asked = [];
  answers = { hello, "turn-submit": (r) => ({ ok: true, turn: turnOf(r.payload) }) };
  server = net.createServer((conn) =>
    conn.once("data", (chunk) => {
      const r = JSON.parse(chunk.toString()) as Raw;
      asked.push(r);
      const answer = answers[r.verb]?.(r) ?? null;
      if (answer) conn.end(`${JSON.stringify(answer)}\n`);
      else conn.destroy();
    }),
  );
  await new Promise<void>((resolve) => server!.listen(daemonSocketPath(home), resolve));
});

afterEach(() => {
  server?.close();
  fs.rmSync(home, { recursive: true, force: true });
  if (was.home === undefined) delete process.env["KIWI_HOME"];
  else process.env["KIWI_HOME"] = was.home;
  store.channels = was.channels;
  store.person = was.person;
  if (was.github) store.github = was.github;
  signedInAgain();
});

test("a message goes with the channel key's signature, a proof bound to it, and the person's signature over that proof", async () => {
  const got = await leadSend({ ...ASK, id: ID, body: "ship it", to: ["atlas"], reIds: ["fedcba9876543210"] });
  expect("turn" in got && got.turn.id).toBe(ID);
  const { payload, proof, person: countersigned } = of("turn-submit")[0]!;
  expect(payload).toMatchObject({ id: ID, from: "jow", kind: "msg", body: "ship it", to: ["atlas"], reIds: ["fedcba9876543210"], pk: me.pk });
  expect(proof).toMatchObject({ t: "kiwi.turn.v1", op: "submit", machine: "mac-pk", room: ROOM, agent: "atlas", agentPk: "atlas-pk", id: ID, digest: digestOf(payload), by: person.pk, pk: me.pk });
  expect(countersigned).toMatchObject({ t: "kiwi.turn.person.v1", machine: "mac-pk", proof: proof.sig, pk: person.pk });
  expect(await Promise.all([payload, proof, countersigned].map((x) => verify(x)))).toEqual([true, true, true]);
});

test("an image travels sealed beside the message, and only its signed key opens it", async () => {
  const data = Buffer.from("not really a png").toString("base64");
  await leadSend({ ...ASK, id: ID, body: "", images: [{ name: "a.png", mime: "image/png", data }] });
  const { payload, blobs } = of("turn-submit")[0]!;
  const ref = payload.imgs[0].ref;
  expect(blobs.map((b: Raw) => b.id)).toEqual([ref.id]);
  expect(JSON.stringify(payload)).not.toContain(data);
  const raw = await openBlob(ref, fromBase64(blobs[0].data));
  expect(Buffer.from(raw!).toString("base64")).toBe(data);
  expect(ref.size).toBe(raw!.length);
});

test("on a computer paired with nobody, the proof says so and carries no person", async () => {
  answers["hello"] = () => ({ ...hello(), certified: false, person: null });
  await leadSend({ ...ASK, id: ID, body: "hi" });
  const sent = of("turn-submit")[0]!;
  expect(sent.proof.by).toBeNull();
  expect("person" in sent).toBe(false);
});

test("a refusal comes back with its code; no answer at all is thrown, so nobody takes it for a refusal", async () => {
  answers["turn-submit"] = () => ({ ok: false, code: "harness_cant", error: "this harness can't" });
  expect(await leadSend({ ...ASK, id: ID, body: "hi" })).toEqual({ refused: "harness_cant", why: "this harness can't" });
  answers["turn-submit"] = () => null;
  expect(leadSend({ ...ASK, id: ID, body: "hi" })).rejects.toThrow("closed the connection");
});

test("every read is signed with its own nonce", async () => {
  answers["turns"] = () => ({ ok: true, turns: [], seen: "s" });
  expect(await leadTurns(ASK)).toEqual({ turns: [], seen: "s" });
  await leadTurns(ASK, "s");
  const [a, b] = of("turns");
  expect(a!.proof).toMatchObject({ op: "read" });
  expect(a!.proof.nonce).toMatch(/^[A-Za-z0-9_-]{16,64}$/);
  expect(a!.proof.nonce).not.toBe(b!.proof.nonce);
  expect(b!.seen).toBe("s");
});

test("taking a message back names the exact message that was sent", async () => {
  await leadSend({ ...ASK, id: ID, body: "wait" });
  const { payload, proof } = of("turn-submit")[0]!;
  answers["turn-withdraw"] = () => ({ ok: true, turn: turnOf(payload, { session: "withdrawn", copy: { state: "none" } }) });
  const got = await leadWithdraw(ASK, payload);
  expect("turn" in got && got.turn.session).toBe("withdrawn");
  expect(of("turn-withdraw")[0]!.proof).toMatchObject({ op: "withdraw", id: ID, digest: proof.digest });
});

test("the app says which key it uses when the daemon holds another, and only then", async () => {
  let held: string | null = null;
  answers["turn-app"] = (r) => ({ ok: true, app: (held = r.app?.pk ?? null) });
  answers["turn-reach"] = () => (held ? { ok: true, takes: true, images: true, midTurn: "joins", app: held } : { ok: true, takes: false, code: "not_here", why: "no app", app: null });
  expect(await leadReach(ASK)).toEqual({ takes: true, images: true, midTurn: "joins" });
  expect(of("turn-app")[0]!.app).toMatchObject({ t: "kiwi.app.v1", machine: "mac-pk", person: person.pk, pk: person.pk });
  expect(await verify(of("turn-app")[0]!.app)).toBe(true);
  await leadReach(ASK);
  expect(of("turn-app")).toHaveLength(1);
});

test("a signed-out app clears its key and signs nothing more until it's signed in again", async () => {
  answers["turn-app"] = () => ({ ok: true, app: null });
  await forgetThisApp();
  expect(of("turn-app")[0]!.app).toBeNull();
  asked = [];
  expect(await leadReach(ASK)).toMatchObject({ takes: false, code: "not_here" });
  expect(await leadSend({ ...ASK, id: ID, body: "hi" })).toEqual({ refused: null, why: "this app is signed out" });
  expect(asked).toEqual([]);
});

test("a daemon from before this answers that it can't, without a code", async () => {
  answers["turn-reach"] = () => ({ ok: false, error: "unknown verb" });
  expect(await leadReach(ASK)).toEqual({ takes: false, code: null, why: "unknown verb" });
});
