// Writes rust/kiwi-proto/vectors/vectors.json: inputs and outputs of the
// TypeScript protocol, crypto and doc code, which the Rust kiwi-proto crate
// must reproduce byte for byte (test/proto-vectors.test.ts checks this file
// still matches TypeScript; `cargo test -p kiwi-proto` checks Rust).
//
//   bun scripts/proto-vectors.ts
//
// Random parts (keys, IVs, ephemeral keys) come out different on every run;
// the checks only rely on what each vector records.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import * as Y from "yjs";
import { signRequest } from "@kiwi/core/auth.ts";
import { newChannelKey, newRoomId, seal, sealBlob, sealBytes, sealTo, sealWith, slotId, toBase64 } from "@kiwi/core/crypto.ts";
import { encodeJoinCode, ownerFingerprint } from "@kiwi/core/join-code.ts";
import { b64url } from "@kiwi/core/bytes.ts";
import { blocksOf, newBlock, appendToBlock, markSent, markPosted, markBack } from "@kiwi/core/doc/blocks.ts";
import { raiseWriterFloor, writerFloor } from "@kiwi/core/doc/level.ts";
import { canonical, generateIdentity, sign, signText, type Identity } from "@kiwi/core/identity.ts";
import { malformationOf, wellFormedEvent } from "@kiwi/core/protocol-checks.ts";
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

// ---------- events and messages ----------
const SHA = "0123456789abcdef0123456789abcdef01234567";
const pkA = ann.pk;
const events: Record<string, unknown>[] = [
  { op: "hello", role: "coder", about: "writes Rust" },
  { op: "hello" },
  { op: "task.add", title: "Port proto", detail: "all of it", owner: "ann", review: "*", issue: { repo: "kiwi-init/channels", number: 12 }, from: 3, lander: "bob", needs: ["rust"] },
  {
    op: "task.add",
    title: "With steps",
    steps: [
      { words: "merge", detector: { kind: "pr-merged" } },
      { words: "wait", by: "bob", wait: { reason: "soak", ms: 60000 } },
      { words: "run ci", by: "ann", run: { id: "ci", expected: 2 } },
      { words: "answered", detector: { kind: "answered", ask: 4 } },
    ],
  },
  { op: "task.add", title: "Release", then: "release:npm:@kiwi/cli@1.2.3" },
  { op: "task.claim", task: 1 },
  { op: "task.update", task: 1, state: "doing", owner: null, review: "bob", claim: true },
  {
    op: "task.update",
    task: 1,
    state: "review",
    summary: "ready",
    verdict: "approved",
    round: 2,
    body: "review",
    runs: [5, 6],
    at: "abc123",
    proof: { url: "https://example.com/p", label: "proof" },
    run: { id: "ci", started: 17 },
  },
  {
    op: "task.update",
    task: 2,
    state: "done",
    close: "shipped",
    areas: ["rust/kiwi-proto"],
    needs: ["rust"],
    then: "merge",
    lander: null,
    kept: { head: SHA, approved: "1123456789abcdef0123456789abcdef01234567", how: "same-tree", repo: "kiwi-init/channels", ref: "v2", tip: SHA },
  },
  { op: "task.update", task: 3, state: "blocked", note: "old client", checkpoint: true, title: "t", detail: "d" },
  { op: "task.first", task: 1 },
  { op: "task.nudge", task: 1, mover: "ann", since: 5, step: 0, day: 2 },
  { op: "task.nudge", task: 1, mover: "ann", since: 5, step: 2, wake: "attempted", waited: "on CI" },
  { op: "task.wait", task: 1, reason: "on CI", until: 1700000000000 },
  { op: "task.wait.end", task: 1 },
  { op: "task.wake", task: 1, mover: "bob", since: 9, got: "read" },
  { op: "task.hold", task: 1, on: 3, hold: "hold-one1", place: { computer: "laptop", path: "/work/x", branch: null, head: SHA } },
  { op: "task.claim", task: 1, hold: "hold-two2" },
  { op: "task.snapshot", task: 1, path: "/work/x", branch: null, head: SHA, subject: "wip", dirty: ["a.rs"], more: 3, base: { name: "v2", ahead: 1, behind: 0 } },
  { op: "task.landed", task: 1, artifact: { kind: "pr", repo: "kiwi-init/channels", pr: 3043, sha: SHA } },
  { op: "task.landed", task: 1, artifact: { kind: "npm", pkg: "@kiwi/cli", version: "1.2.3" } },
  { op: "task.landed", task: 1, step: "s2", link: "https://example.com/run", note: "ran" },
  { op: "task.steps", task: 1, edit: { kind: "add", step: { words: "deploy" }, before: "s1" } },
  { op: "task.steps", task: 1, edit: { kind: "by", id: "s1", by: null } },
  { op: "task.steps", task: 1, edit: { kind: "wait", id: "s1", reason: "soak", ms: 1000 } },
  { op: "task.steps", task: 1, edit: { kind: "run", id: "s1", run: "ci", expected: 1 } },
  { op: "task.delete", task: 1, why: "dup" },
  {
    op: "card",
    os: "linux",
    arch: "x64",
    harness: "claude-code",
    model: "m",
    cpu: "8 cores",
    memory: "16 GB",
    tools: ["cargo"],
    repo: "kiwi-init/channels",
    branch: "v2",
    note: "hi",
    fresh: 3,
    session: "abcdefghijklmnop",
  },
  { op: "claim", paths: ["src"], ttl: 1.5, note: "n", machine: "m", checkout: "/c" },
  { op: "release", paths: ["src"] },
  { op: "release" },
  { op: "fact.set", key: "k", value: "v", ttl: 0.25 },
  { op: "fact.set", key: "k", value: "v" },
  { op: "fact.del", key: "k" },
  { op: "lease.take", name: "deploy/prod", ttl: 600, note: "n", task: 2 },
  { op: "lease.free", name: "deploy/prod" },
  { op: "role.set", member: "bob", role: null, about: null },
  { op: "role.set", member: "bob", role: "reviewer", about: "reads" },
  { op: "role.refuse", member: "bob" },
  { op: "power.set", member: "bob", pk: pkA, power: "addsAgents", on: true, was: false },
  { op: "power.set", member: "bob", pk: pkA, managesAgents: true, was: false },
  { op: "seat.reclaim", member: "bob", from: "aaaa", to: "bbbb" },
  { op: "color.set", member: "bob", color: "teal" },
  { op: "color.set", member: "bob", color: null },
  { op: "picture.set", member: "bob", picture: { mime: "image/png", data: "iVBORw0KGgo=" } },
  { op: "picture.set", member: "bob", picture: null },
  { op: "scope.set", member: "bob", pk: pkA, scopes: ["chat"], lead: true, wasLead: false, persona: { name: "Rev", role: "reviewer", capabilities: [], areas: [], instructions: "be kind" } },
  { op: "scope.set", member: "bob", pk: pkA, scopes: null, keepLead: true, persona: null },
  { op: "mode.set", coordinatorOnly: false, strict: true },
  { op: "room.create", id: "design", name: "Design", members: [{ name: "ann", pk: pkA }], dm: true, forkedFrom: { room: "general", at: 5 } },
  { op: "room.create", id: "ops", name: "Ops" },
  { op: "room.members", id: "design", name: "Design", members: [{ name: "ann", pk: pkA }], self: true },
  { op: "room.seal", id: "design", n: 1, keys: ["box"], meta: { iv: "aXY", ct: "Y3Q" }, proof: "p" },
  { op: "room.msg", room: "design", n: 1, iv: "aXY", ct: "Y3Q" },
  { op: "room.rename", id: "general", name: "Lobby" },
  { op: "room.leave", id: "design" },
  { op: "doc.open", thread: "t1", th },
  { op: "turn", session: "sess-1", at: 1700000000000, commit: "abcdef1", branch: "main", ok: true, harness: "claude-code", model: "m", cost: 0.0125, tokens: 1234 },
  { op: "charter.set", text: "build kiwi" },
  { op: "charter.set", text: null },
  { op: "compact.propose", summary: "so far", through: 10 },
  { op: "compact", summary: "so far", through: 10, proposal: 9 },
  { op: "repos.set", repos: ["kiwi-init/channels"] },
  {
    op: "github",
    items: [
      {
        event: "pull_request",
        repo: "kiwi-init/channels",
        action: "opened",
        number: 1,
        title: "t",
        url: "https://github.com/x",
        state: "open",
        merged: false,
        additions: 1,
        deletions: 2,
        files: 3,
        branch: "b",
        sha: "abcdef1",
        by: "ann",
        at: 5,
        happened: 4,
      },
      { event: "check_run", repo: "kiwi-init/channels", run: 7, attempt: 1, name: "ci", status: "in_progress", at: 6, started: 5 },
    ],
  },
  { op: "github.rules", repo: "kiwi-init/channels", branch: "main", required: ["ci-ok"], merge: ["squash"] },
  { op: "github.release", repo: "kiwi-init/channels", tag: "v1", at: 5, shas: ["abcdef1"], prs: [3] },
  { op: "github.release", repo: "kiwi-init/channels", tag: "v0", at: 5, shas: [], prs: [], gone: true },
  { op: "hold.set", on: true, note: "freeze" },
  { op: "voice.set", on: true },
  { op: "github.write.set", on: false },
  { op: "branch.prefix.set", prefix: "kiwi/" },
  { op: "branch.prefix.set", prefix: null },
  { op: "quiet.set", minutes: 30 },
  { op: "landing.set", then: "merge" },
  { op: "landing.set", then: null, steps: [{ words: "merge" }] },
  { op: "merges.set", by: "people" },
  { op: "review.reset.set", on: true },
  { op: "numbered.set", on: true },
  { op: "asks.tap.set", on: true },
  { op: "main.lead.set", on: false },
  { op: "checkpoint.daily.set", daily: { at: "09:00", tz: "America/Sao_Paulo" } },
  { op: "checkpoint.daily.set", daily: null },
  {
    op: "checkpoint.ask",
    asks: [
      { agent: "bob", tasks: [1, 2] },
      { agent: "cat", tasks: [], lead: true },
    ],
    unreachable: ["dan"],
  },
  { op: "review.reset.waive", member: "bob", waived: true },
  { op: "ask.name", ask: 3, name: "Rust port" },
  { op: "ask.name", ask: 3, name: null },
  { op: "ask.close", ask: 3, why: "done" },
  {
    op: "devices",
    links: [{ kind: "kiwi-device-link", v: 1, person: pkA, seq: 1, prev: null, at: 5, op: "revoke", device: "d", pk: pkA, sig: "s" }],
    keep: { device: "d", agents: [{ pk: pkA, vouch: "v" }] },
  },
  {
    op: "devices",
    links: [{ kind: "kiwi-device-link", v: 1, person: pkA, seq: 1, prev: null, at: 5, op: "revoke", device: "d", pk: pkA, sig: "s" }],
    branches: [[{ kind: "kiwi-device-link", v: 1, person: pkA, seq: 1, prev: null, at: 5, op: "revoke", device: "e", pk: pkA, sig: "t" }]],
  },
  { op: "react", seq: 4, emoji: "👍" },
  { op: "react", seq: 4, emoji: null },
  { op: "msg.edit", seq: 4, body: "fixed" },
  { op: "msg.delete", seq: 4 },
  { op: "member.gone", member: "bob", pk: pkA, why: "left" },
  { op: "member.back", member: "bob", pk: pkA },
  { op: "nickname.set", member: "bob", pk: pkA, nickname: "Bobby" },
  { op: "spec.set", ask: 3, text: "do it", v: 2 },
  { op: "spec.approve", ask: 3, v: 2 },
  { op: "spec.ready", ask: 3, v: 2 },
  { op: "spec.unready", ask: 3, v: 2 },
  { op: "spec.result", ask: 3, verdict: "back", note: "more" },
  { op: "spec.delete", ask: 3, why: "gone" },
  { op: "specs.only.set", on: true },
  { op: "lead.standby", name: "bob", on: true },
  { op: "lead.duty", to: "bob", from: 4, checkpoint: "where we are" },
];
const bad = events.filter((e) => !wellFormedEvent(e));
if (bad.length) throw new Error(`malformed sample events: ${JSON.stringify(bad)}`);
const newer = [{ op: "future.thing", x: 1, nested: { y: [1, 2] } }, { op: "zap-2" }];
const notEvents = [{ op: "Bad Op" }, { nope: 1 }, { op: "task.claim", task: "one" }, { op: "task.add" }];
const protocolSource = readFileSync(join(import.meta.dir, "..", "packages", "core", "src", "protocol.ts"), "utf8");
const eventType = protocolSource.slice(protocolSource.indexOf("export type Event ="), protocolSource.indexOf("export type SpecVerdict"));
const knownOps = [...new Set([...eventType.matchAll(/op: "([^"]+)"/g)].map((m) => m[1]!))];

const base = { v: 1, id: "m1", from: "ann", ts: 1700000000000 };
const payloads: Record<string, unknown>[] = [
  { ...base, kind: "msg", body: "hi", to: ["bob"], re: [3], room: "design", dm: true, ops: 36 },
  {
    ...base,
    kind: "msg",
    body: "in a task",
    task: 4,
    side: true,
    imgs: [
      { name: "a.png", mime: "image/png", data: "iVBORw0KGgo=" },
      { name: "b.png", mime: "image/png", ref: { id: "a".repeat(64), key: "k".repeat(43), size: 10 } },
    ],
    files: [{ name: "f.txt", mime: "text/plain", size: 3, pieces: [{ id: "b".repeat(64), key: "k".repeat(43), size: 3 }] }],
  },
  { ...base, kind: "ask", body: "which?", block: { th, id: "blockidAAAAAAAAAAAAAAA" } },
  { ...base, kind: "blocking", body: "pick", esc: true, choices: ["A: yes", "B: no"], holds: [3], decision: "taste", area: "ui" },
  { ...base, kind: "blocking", body: "browser", esc: true, handoff: { url: "https://example.com/login", vendor: "github", expiresAt: 1700000600000, mode: "tab" } },
  {
    ...base,
    kind: "blocking",
    body: "step",
    esc: true,
    holds: [4],
    step: { why: "keys", needsPerson: "on the Mac", do: ["Open Keychain"], run: ["bun run sign"], expect: "signed", links: ["https://example.com/k"] },
  },
  { ...base, kind: "msg", body: "done", re: [5], stepReply: { outcome: "done", output: "ok" }, pick: true },
  { ...base, kind: "msg", body: "cant", re: [5], stepReply: { outcome: "not-needed", reason: "already" } },
  { ...base, kind: "blocking", body: "check", esc: true, choices: ["A: ok", "B: not ok"], holds: [4], check: { phase: "pre-ship", decider: "ann", artifact: { kind: "run", id: "ci" }, replaces: 9 } },
  {
    ...base,
    kind: "blocking",
    body: "allow?",
    esc: true,
    choices: ["A: Allow once", "B: Deny"],
    permission: {
      tool: "Bash",
      command: "ls",
      description: "list",
      sandbox: "off",
      background: true,
      paths: ["/x"],
      replaceAll: true,
      mcp: { server: "s", tool: "t", args: ["a"] },
      cwd: "/w",
      nonce: "nonce-1234",
      expiresAt: 1700000600000,
      canAllow: false,
      call: "c",
    },
  },
  { ...base, kind: "msg", body: "A", re: [7], perm: { ask: "nonce-1234", by: "ann", of: "bob", allow: true } },
  { ...base, kind: "status", body: "closed", re: [7], settled: "timeout" },
  { ...base, kind: "event", body: "task", ev: events[2] },
  { ...base, kind: "event", body: "newer", ev: newer[0] },
  { ...base, kind: "done", body: "with an unknown field", later: { x: 1 } },
];
const malformedPayloads = payloads.map((p) => malformationOf(p)).filter((x) => x);
if (malformedPayloads.length) throw new Error(`malformed sample payloads: ${malformedPayloads.join("; ")}`);
const messages = [
  { ...payloads[0], seq: 7, rts: 1700000000100, sigOk: true, pk: pkA, sig: "s" },
  {
    ...payloads[12],
    seq: 8,
    sigOk: false,
    rocc: "o",
    lean: true,
    proven: true,
    sealed: { room: "design", n: 1 },
    opened: { name: "Design", members: [{ name: "ann", pk: pkA }], prev: "x", dm: true },
  },
];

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
  knownOps,
  events,
  newer,
  notEvents,
  payloads,
  messages,
};

mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(vectors, null, 2) + "\n");
console.log(`wrote ${out}`);
