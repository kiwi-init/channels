// Writes records_i.json.gz: what the TypeScript record readers answer over opened member
// records, delegations, channel settings and snapshots. tests/records_i_vectors.rs must
// answer the same. Run from the repo root: bun rust/kiwi-core/vectors/records_i.ts
//
// Member records are real ones: makeRecord signs each roster entry recorded in fold.json.gz
// (and odd ones besides), sealed and opened again by readRecord. The Rust side gets the
// plaintext and checks signatures with kiwi-proto. Settings wrap the recorded floors.
// Snapshots: toWire / fromWire / baseFromWire over every recorded fold base, and
// openSnapshot over real sealed snapshots whose plaintexts are kept for read_snapshot.
import * as Effect from "effect/Effect";
import { newChannelKey, sealBytes, sealWith, type ChannelAccess } from "../../../packages/core/src/crypto.ts";
import { b64url } from "../../../packages/core/src/bytes.ts";
import { canonical, generateIdentity, sign, type Identity } from "../../../packages/core/src/identity.ts";
import { makeRecord, readRecord, type Member } from "../../../packages/core/src/membership.ts";
import { DELEGATION_DAYS, delegatedMember, makeDelegation, readDelegation, type Delegation } from "../../../packages/core/src/delegation.ts";
import { baseFromWire, fromWire, readableWire, toWire, wellFormedWire } from "../../../packages/core/src/base-wire.ts";
import { openSnapshot, sealSnapshot, wellFormedSnapshot } from "../../../packages/core/src/snapshot.ts";
import { ChannelSettings } from "../../../packages/core/src/client/settings.ts";
import type { FoldBase } from "../../../packages/core/src/state.ts";

// newestRecord and delegatedRecord live in client/info.ts; newestRecord isn't exported, so
// the module is loaded with an export added.
Bun.plugin({
  name: "expose-newest-record",
  setup(build) {
    build.onLoad({ filter: /client\/info\.ts$/ }, async ({ path }) => ({
      contents: `${await Bun.file(path).text()}\nexport { newestRecord as __newestRecord };\n`,
      loader: "ts",
    }));
  },
});
const info = (await import("../../../packages/core/src/client/info.ts")) as unknown as {
  __newestRecord: (room: string, served: Member, leaving: boolean) => Member;
  delegatedRecord: (read: { member: Member; signer: string; fields: string[] }, d: string | undefined, room: string, ownerPk: string) => Promise<Member | undefined>;
  keepRecordsIn: (m: { get(room: string, pk: string): Member | null; set(room: string, pk: string, m: Member): void }) => void;
};

type Case = { roster: Record<string, unknown>[]; roomsFloor: unknown; guardFloor: unknown; base?: FoldBase };

const dir = new URL("./", import.meta.url);
const cases = JSON.parse(new TextDecoder().decode(Bun.gunzipSync(await Bun.file(new URL("fold.json.gz", dir)).bytes()))) as Case[];
const json = <T>(x: T): T => (x === undefined ? (null as T) : JSON.parse(JSON.stringify(x)));

const ROOM = "ab".repeat(16);
const DAY_MS = 86_400_000;
const key = newChannelKey();
const owner = await generateIdentity("owner");
const other = await generateIdentity("other");
const device = await generateIdentity("machine");
const person = await generateIdentity("person");

// ---- NAME_RE: every code point it takes as a letter or number ----

const letter = /^[\p{L}\p{N}]$/u;
const nameRanges: [number, number][] = [];
for (let c = 0; c <= 0x10ffff; c++) {
  if (c >= 0xd800 && c <= 0xdfff) continue;
  if (!letter.test(String.fromCodePoint(c))) continue;
  const last = nameRanges.at(-1);
  if (last && last[1] === c - 1) last[1] = c;
  else nameRanges.push([c, c]);
}

// ---- member records ----

const records: unknown[] = [];
const unsigned = (r: object) => ({ ...r, pk: undefined, sig: undefined });

async function readCase(raw: string, pk: string, room = ROOM, ownerPk = owner.pk, delegations: Delegation[] = []): Promise<void> {
  const sealed = await sealWith(key, raw, `mc-member\n${room}`);
  const read = await readRecord(key, sealed, room, pk, ownerPk);
  const delegated = [];
  if (read) {
    for (const d of delegations) {
      delegated.push({ d, ok: delegatedMember(read, d), record: json(await info.delegatedRecord(read, JSON.stringify(d), room, ownerPk)) });
    }
  }
  records.push({ raw, room, pk, ownerPk, out: json(read), ...(delegated.length ? { delegated } : {}) });
}

const rosterSeen = new Set<string>();
const roster: Record<string, unknown>[] = [];
for (const c of cases)
  for (const r of c.roster) {
    const k = JSON.stringify(r);
    if (!rosterSeen.has(k)) rosterSeen.add(k), roster.push(r);
  }

type Info = Parameters<typeof makeRecord>[2];
const infoOf = (r: Record<string, unknown>): Info => {
  const own = r.owner === true;
  return { ...(r as object), pk: own ? owner.pk : (r.pk as string), xpk: (r.xpk as string) ?? `x-${r.pk as string}`, owner: own } as Info;
};

// Odd things a record may carry, each signed in by the owner (or, where noted, someone else).
const odd: [string, Record<string, unknown>][] = [
  ["scopes garbled", { scopes: "everything" }],
  ["scopes unknown", { scopes: ["post", "bogus", "facts"] }],
  ["scopes null", { scopes: null }],
  ["later null", { later: { scopes: null, since: 3 } }],
  ["later garbled", { later: { scopes: 5, since: 4 } }],
  ["later no scopes", { later: { since: 4 } }],
  ["later bad since", { later: { scopes: ["post"], since: 4.5 } }],
  ["later text", { later: "soon" }],
  ["later role", { laterRole: { role: null, about: "rules", since: 9 } }],
  ["later role bad", { laterRole: { role: 5, since: 9 } }],
  ["runs human", { kind: "human", runs: { harness: "codex", model: "gpt" } }],
  ["runs agent", { kind: "agent", runs: { harness: "a\nb", model: "m".repeat(100) } }],
  ["runs bad", { kind: "agent", runs: { harness: "codex" } }],
  ["persona bad", { kind: "agent", persona: { name: "" } }],
  ["person long", { person: "p".repeat(65) }],
  ["person ok", { person: "p".repeat(64) }],
  ["device human", { kind: "human", device: { pk: "d".repeat(43), label: "phone", as: "phone" } }],
  ["device odd", { kind: "human", device: { label: "tv", as: "tv" } }],
  ["device agent", { kind: "agent", device: { label: "mac", as: "desktop" } }],
  ["from long", { from: { pk: "k", label: "l".repeat(65) } }],
  ["from ok", { from: { pk: "k", label: "mac", extra: 1 } }],
  ["color bad", { kind: "human", color: "black" }],
  ["color ok", { kind: "human", color: "teal" }],
  ["display odd", { display: " a‮  b\n" + "c".repeat(100) }],
  ["display blank", { display: " ​ " }],
  ["display number", { display: 5 }],
  ["owner flag", { owner: true }],
  ["owner truthy", { owner: 1 }],
  ["kind computer", { kind: "computer" }],
  ["kind odd", { kind: 3 }],
  ["powers", { kind: "human", addsAgents: true, answersDecisions: "yes", managesAgents: true }],
  ["powers agent", { kind: "agent", addsAgents: true }],
  ["role null", { role: null }],
  ["role number", { role: 5 }],
  ["about text", { about: "rules\nhere" }],
  ["sponsor extra", { sponsor: { user: "u", name: "n", extra: true } }],
  ["sponsor ok", { sponsor: { user: "u", name: "n", handle: "h" } }],
  ["sponsor null", { sponsor: null }],
  ["mxpk missing", { mxpk: undefined }],
  ["at float", { at: 5.5 }],
  ["at text", { at: "5" }],
  ["name unicode", { name: "名前_ü.ok-1" }],
  ["name mark", { name: "é" }],
  ["name symbol", { name: "Ⓐbc" }],
  ["name long", { name: "n".repeat(33) }],
  ["name 32", { name: "n".repeat(32) }],
  ["name number", { name: 123 }],
  ["name emoji", { name: "a😀" }],
  ["key order", { "1": "first", zeta: true }],
];

let i = 0;
for (const r of roster) {
  const inf = infoOf(r);
  const rec = await makeRecord(owner, ROOM, inf);
  await readCase(JSON.stringify(rec), inf.pk);
  // Every so often: the same record forged, tampered, or read as another key or room.
  if (i % 7 === 0) await readCase(JSON.stringify(await sign(other, unsigned(rec))), inf.pk);
  if (i % 11 === 0) await readCase(JSON.stringify({ ...rec, name: `${rec.name}x`.slice(0, 32) }), inf.pk);
  if (i % 13 === 0) await readCase(JSON.stringify(rec), inf.pk, "cd".repeat(16));
  if (i % 17 === 0) await readCase(JSON.stringify(rec), "not-this-key");
  if (i % 19 === 0) await readCase(JSON.stringify(rec), inf.pk, ROOM, other.pk);
  i++;
}
const base = await makeRecord(owner, ROOM, { name: "claude", pk: "member-key", xpk: "member-xpk", kind: "agent" });
for (const [, extra] of odd) {
  const changed = { ...unsigned(base), ...extra };
  await readCase(JSON.stringify(await sign(owner, changed)), "member-key");
  await readCase(JSON.stringify(await sign(other, changed)), "member-key");
}
// The owner's own record, and one that claims to be.
const own = await makeRecord(owner, ROOM, { name: "jow", pk: owner.pk, xpk: owner.xpk!, kind: "human", owner: true, color: "red" });
await readCase(JSON.stringify(own), owner.pk);
await readCase(JSON.stringify(await sign(owner, { ...unsigned(own), scopes: ["post"], later: { scopes: null, since: 2 }, laterRole: { role: "x", since: 3 }, runs: { harness: "h", model: "m" } })), owner.pk);
await readCase(JSON.stringify(await sign(other, { ...unsigned(own), member: other.pk })), other.pk);
for (const raw of ["not json", "null", "[]", "5", '"text"', "{}", '{"pk":5}', JSON.stringify({ ...unsigned(base), pk: owner.pk })]) await readCase(raw, "member-key");

// Records a delegate signed, against delegations that cover them or don't.
const d = await makeDelegation(owner, ROOM, { pk: device.pk, xpk: device.xpk! }, person.pk);
const dOther = await makeDelegation(owner, ROOM, { pk: device.pk, xpk: device.xpk! }, other.pk);
const dOld = await makeDelegation(owner, ROOM, { pk: device.pk, xpk: device.xpk! }, person.pk, d.at - 30 * DAY_MS);
const ownAgent = await makeRecord(device, ROOM, { name: "helper", pk: "agent-key", xpk: "agent-xpk", kind: "agent", from: { pk: device.pk, label: "mac" }, sponsor: { user: person.pk, name: "Jo" } });
const delegateCases: Record<string, unknown>[] = [
  {},
  { at: d.at - 60_000 },
  { at: d.at - DAY_MS },
  { at: d.until },
  { role: "lead" },
  { kind: "human" },
  { from: { pk: other.pk, label: "other" } },
  { sponsor: { user: other.pk, name: "Eve" } },
  { scopes: ["post"] },
];
for (const extra of delegateCases) {
  await readCase(JSON.stringify(await sign(device, { ...unsigned(ownAgent), ...extra })), "agent-key", ROOM, owner.pk, [d, dOther, dOld]);
}

// ---- delegations ----

const delegations: unknown[] = [];
async function delegationCase(x: unknown, room = ROOM): Promise<void> {
  delegations.push({ x, room, ownerPk: owner.pk, out: json(await readDelegation(x, room, owner.pk)) });
}
const body = { ...d, pk: undefined, sig: undefined };
for (const x of [
  d,
  JSON.stringify(d),
  dOther,
  dOld,
  await makeDelegation(other, ROOM, { pk: device.pk, xpk: device.xpk! }, person.pk),
  { ...d, until: d.until + DAY_MS },
  { ...d, delegate: other.pk },
  await sign(owner, { ...body, scope: "everything" }),
  await sign(owner, { ...body, extra: true }),
  await sign(owner, { ...body, until: body.at + (DELEGATION_DAYS + 1) * DAY_MS }),
  await sign(owner, { ...body, until: body.at }),
  await sign(owner, { ...body, at: 1.5, until: 2 }),
  await sign(owner, { ...body, delegate: owner.pk }),
  await sign(owner, { ...body, person: "short" }),
  await sign(owner, { ...body, v: 2 }),
  await sign(owner, { ...body, kind: "other" }),
  "not json",
  "[1]",
  [d],
  null,
  5,
]) {
  await delegationCase(x);
}
await delegationCase(d, "cd".repeat(16));

// ---- newestRecord ----

const memory = new Map<string, Member>();
info.keepRecordsIn({ get: (room, pk) => memory.get(`${room}/${pk}`) ?? null, set: (room, pk, m) => void memory.set(`${room}/${pk}`, m) });
const m = (at: number, extra: Partial<Member> = {}): Member => ({ name: "win", pk: "k", xpk: "x", owner: false, at, active: true, kind: "agent", ...extra });
const seens: (Member | undefined)[] = [undefined, m(1), m(5), m(10), m(5, { active: false }), m(10, { active: false }), m(5, { signedBy: "dev" }), m(1, { signedBy: "dev", name: "old" })];
const serveds: Member[] = [m(5), m(5, { signedBy: "dev" }), m(10, { role: "lead" }), m(1, { signedBy: "dev" }), m(5, { active: false })];
const newest: unknown[] = [];
for (const seen of seens)
  for (const served of serveds)
    for (const leaving of [false, true]) {
      memory.clear();
      if (seen) memory.set(`${ROOM}/k`, structuredClone(seen));
      const got = info.__newestRecord(ROOM, structuredClone(served), leaving);
      newest.push({ seen: json(seen), served, leaving, member: got, after: json(memory.get(`${ROOM}/k`)) });
    }

// ---- settings: rooms() and guard() ----

const settingsReader = new ChannelSettings(null as never, null as never);
async function readSettings(o: unknown): Promise<{ rooms: unknown; guard: unknown }> {
  (settingsReader as unknown as { settings: () => unknown }).settings = () => Effect.succeed(o);
  const rooms = await Effect.runPromise(settingsReader.fx.rooms() as Effect.Effect<unknown>);
  const guard = await Effect.runPromise(settingsReader.fx.guard() as Effect.Effect<unknown>);
  return { rooms: json(rooms), guard: json(guard) };
}
const settings: unknown[] = [];
const signedSettings = (extra: Record<string, unknown>) => ({ what: "channel-settings", room: ROOM, at: 1_700_000_000_000, ...extra, pk: owner.pk, sig: "s" });
const floors = new Set<string>();
for (const c of cases) floors.add(JSON.stringify([c.roomsFloor, c.guardFloor]));
for (const f of floors) {
  const [rooms, guard] = JSON.parse(f) as [unknown, { charter?: unknown; hold?: unknown; repos?: unknown } | null];
  const o = signedSettings({ ...(rooms ? { rooms } : {}), ...(guard?.charter ? { charter: guard.charter } : {}), ...(guard?.hold ? { hold: guard.hold } : {}), ...(guard?.repos ? { repos: guard.repos } : {}) });
  settings.push({ settings: o, ...(await readSettings(o)) });
}
const oddSettings: unknown[] = [
  null,
  {},
  { compress: true },
  { rooms: null },
  { rooms: "general" },
  { rooms: { list: [], since: 0 } },
  { rooms: { list: [{ id: "general", name: "General" }], since: 1.5 } },
  { rooms: { list: [{ id: "general", name: "General" }], since: "1" } },
  { rooms: { list: { id: "general" }, since: 1 } },
  { rooms: { list: [null, 5, "r", [], { id: "Bad", name: "x" }, { id: "r1", name: 3 }, { id: "r2", name: "n".repeat(50) }, { id: "-x", name: "x" }, { id: "a".repeat(33), name: "x" }, { id: "ok-1", name: "" }], since: 2 } },
  { rooms: { list: [{ id: "r3", name: "é".repeat(45) }, { id: "r4", name: "😀".repeat(25) }], since: 3 } },
  { charter: { text: "c".repeat(2100), since: 1 } },
  { charter: { text: null, since: 1 } },
  { charter: { text: 5, since: 1 } },
  { charter: { since: 1 } },
  { charter: { text: "x", since: 1.5 } },
  { charter: "text" },
  { hold: { on: true, since: 4 } },
  { hold: { on: false, note: "n".repeat(600), since: 4 } },
  { hold: { on: "yes", since: 4 } },
  { hold: { on: true, note: 5, since: 4 } },
  { hold: { on: true } },
  { repos: { list: ["a/b", "A/B", " c/d ", "nope", 4, "e/f"], since: 9 } },
  { repos: { list: Array.from({ length: 25 }, (_, k) => `o/r${k}`), since: 9 } },
  { repos: { list: "a/b", since: 9 } },
  { repos: { list: [], since: 9 } },
  { repos: { list: ["a/b"] } },
  { charter: { text: "c", since: 1 }, hold: { on: true, since: 2 }, repos: { list: ["a/b"], since: 3 }, rooms: { list: [{ id: "general", name: "g" }], since: 4 } },
  { charter: null, hold: false, repos: 0 },
];
for (const o of oddSettings) settings.push({ settings: o, ...(await readSettings(o === null ? null : signedSettings(o as object))) });

// ---- snapshots ----

// Every recorded base on the wire and back; "base" stands for the case's own base.
const wires: unknown[] = [];
// Key order aside: fromWire spreads keys in another order than the fold writes them.
const same = (a: unknown, b: unknown) => canonical(a) === canonical(b);
cases.forEach((c, k) => {
  if (!c.base) return;
  const wire = json(toWire(c.base));
  const from = json(fromWire(json(wire)));
  const kept = json(baseFromWire(json(wire)));
  wires.push({ case: k, wire, from: same(from, c.base) ? "base" : from, kept: kept === null ? null : same(kept, c.base) ? "base" : kept });
});

// Sealed snapshots: real ones from sealSnapshot, and ones sealed the same way around other
// plaintexts. openSnapshot opens each; the Rust side reads the plaintext.
const access: ChannelAccess = { roomId: ROOM, ownerPk: owner.pk, ownerXpk: owner.xpk!, epoch: 0, keys: { "0": key } };
const enc = new TextEncoder();
async function digest(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  return b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
}
async function deflate(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream("deflate-raw"))).arrayBuffer());
}
async function sealPlain(by: Identity, n: number, plain: string, e = 0) {
  const bytes = enc.encode(plain);
  const hash = await digest(bytes);
  const { iv, ct } = await sealBytes(key, await deflate(bytes), `mc/snapshot\n${ROOM}\n${n}\n${e}`);
  const sealed = await digest(enc.encode(`${iv}.${ct}`));
  const { sig } = await sign(by, { what: "channel-snapshot", room: ROOM, n, e, hash, sealed });
  return { n, e, iv, ct, hash, sig };
}

const snapshots: unknown[] = [];
const bases = cases.map((c, k) => [k, c.base] as const).filter((x): x is readonly [number, FoldBase] => !!x[1] && x[1].n >= 1);
const small = [...bases].sort((a, b) => JSON.stringify(a[1]).length - JSON.stringify(b[1]).length).slice(0, 12);
const withGithub = bases.filter(([, b]) => (b.github?.checks.length ?? 0) > 0).slice(0, 4);
for (const [k, b] of [...small.slice(0, 4), ...withGithub]) {
  const env = await sealSnapshot(owner, access, b);
  if (!env) continue;
  const opened = json(await openSnapshot(access, env));
  const plain = canonical({ v: 8, room: ROOM, base: toWire(b) });
  snapshots.push({ case: k, n: b.n, plain, env, opened: same(opened, b) ? "base" : opened, wellFormed: wellFormedSnapshot(env) });
}
const variants: [string, (b: FoldBase) => unknown][] = [
  ["v7 whole github", (b) => ({ v: 7, room: ROOM, base: { ...toWire(b), github: b.github } })],
  ["v5", (b) => ({ v: 5, room: ROOM, base: toWire(b) })],
  ["v6", (b) => ({ v: 6, room: ROOM, base: toWire(b) })],
  ["v9", (b) => ({ v: 9, room: ROOM, base: toWire(b) })],
  ["v text", (b) => ({ v: "8", room: ROOM, base: toWire(b) })],
  ["other room", (b) => ({ v: 8, room: "cd".repeat(16), base: toWire(b) })],
  ["other n", (b) => ({ v: 8, room: ROOM, base: { ...toWire(b), n: b.n + 1 } })],
  ["outgrown", (b) => ({ v: 8, room: ROOM, base: { ...toWire(b), skipped: true, folded: 1 } })],
  ["skipped current", (b) => ({ v: 8, room: ROOM, base: { ...toWire(b), skipped: true, folded: 99 } })],
  ["broken column", (b) => ({ v: 8, room: ROOM, base: { ...toWire(b), trust: { d: [1], v: [] } } })],
  ["missing column", (b) => ({ v: 8, room: ROOM, base: { ...toWire(b), roomOf: undefined } })],
  ["old sent", (b) => ({ v: 8, room: ROOM, base: { ...toWire(b), oldSent: { d: [3, 2], v: [1, 2] } } })],
  ["missing list", (b) => ({ v: 8, room: ROOM, base: { ...toWire(b), facts: undefined } })],
  ["lead missing", (b) => ({ v: 8, room: ROOM, base: { ...toWire(b), lead: undefined } })],
  ["lead number", (b) => ({ v: 8, room: ROOM, base: { ...toWire(b), lead: 5 } })],
  ["charter text", (b) => ({ v: 8, room: ROOM, base: { ...toWire(b), charter: "x" } })],
  ["voice text", (b) => ({ v: 8, room: ROOM, base: { ...toWire(b), voice: "yes" } })],
  ["quiet ok", (b) => ({ v: 8, room: ROOM, base: { ...toWire(b), quietMs: 20 * 60_000 } })],
  ["quiet odd", (b) => ({ v: 8, room: ROOM, base: { ...toWire(b), quietMs: 90_000 } })],
  ["landing bad", (b) => ({ v: 8, room: ROOM, base: { ...toWire(b), landing: "ship" } })],
  ["landing ok", (b) => ({ v: 8, room: ROOM, base: { ...toWire(b), landing: "release:npm:@a/b@1.2.3" } })],
  ["steps bad", (b) => ({ v: 8, room: ROOM, base: { ...toWire(b), landingSteps: [{ nope: 1 }] } })],
  ["duty ok", (b) => ({ v: 8, room: ROOM, base: { ...toWire(b), duty: { lead: "win", since: 3, by: "jow", at: 5 } } })],
  ["duty bad", (b) => ({ v: 8, room: ROOM, base: { ...toWire(b), duty: { lead: "", since: 3, by: "jow" } } })],
  ["checkpoint bad", (b) => ({ v: 8, room: ROOM, base: { ...toWire(b), checkpoint: { text: "", by: "w", seq: 1, at: 1 } } })],
  [
    "off duty ok",
    (b) => ({
      v: 8,
      room: ROOM,
      base: {
        ...toWire(b),
        offDuty: {
          left: [["win", 3]],
          notes: [
            { seq: 4, kind: "answer", ask: 2, by: "jow", said: "ok" },
            { seq: 5, kind: "hold", task: 1, step: "s", by: "w", reason: "r" },
            { seq: 6, kind: "unhold", task: 1, step: "s", by: "w" },
            { seq: 7, kind: "closed", task: 1, title: "t" },
            { seq: 8, kind: "ticked", ask: 2, boxes: 1 },
          ],
        },
      },
    }),
  ],
  ["off duty bad", (b) => ({ v: 8, room: ROOM, base: { ...toWire(b), offDuty: { left: [], notes: [] } } })],
  ["off duty note bad", (b) => ({ v: 8, room: ROOM, base: { ...toWire(b), offDuty: { left: [["w", 1]], notes: [{ seq: 1, kind: "ticked", ask: 2, boxes: 0 }] } } })],
  ["standbys bad", (b) => ({ v: 8, room: ROOM, base: { ...toWire(b), standbys: [["w", { since: -1, by: "j" }]] } })],
  ["standbys null", (b) => ({ v: 8, room: ROOM, base: { ...toWire(b), standbys: null } })],
  ["lead asks bad", (b) => ({ v: 8, room: ROOM, base: { ...toWire(b), leadAsks: [[1, { sentTo: "w", from: "j", plain: "no" }]] } })],
  ["lead owned bad", (b) => ({ v: 8, room: ROOM, base: { ...toWire(b), leadOwned: [[1, { author: "w", to: [], esc: false, plain: false }]] } })],
  ["base null", () => ({ v: 8, room: ROOM, base: null })],
];
for (const [k, b] of small.slice(4, 8)) {
  for (const [name, make] of variants) {
    const plain = canonical(make(b));
    const env = await sealPlain(owner, b.n, plain);
    const opened = json(await openSnapshot(access, env));
    snapshots.push({ case: k, name, n: b.n, plain, env, opened: opened !== null && same(opened, b) ? "base" : opened, wellFormed: wellFormedSnapshot(env) });
  }
}
// Snapshots that must not open: each changed after sealing, or sealed by someone else.
const sealedCases: unknown[] = [];
async function sealedCase(name: string, k: number, env: unknown, keys: Record<string, string> = access.keys, ownerPk = owner.pk): Promise<void> {
  const b = cases[k]!.base!;
  const opened = json(await openSnapshot({ ...access, keys, ownerPk }, env));
  sealedCases.push({ name, case: k, env, keys, ownerPk, opened: opened !== null && same(opened, b) ? "base" : opened });
}
{
  const [k, b] = small[1]!;
  const good = (await sealSnapshot(owner, access, b))!;
  const plain = canonical({ v: 8, room: ROOM, base: toWire(b) });
  await sealedCase("good", k, good);
  await sealedCase("good, epoch 3", k, await sealPlain(owner, b.n, plain, 3), { "3": key });
  await sealedCase("no key for its epoch", k, await sealPlain(owner, b.n, plain, 3));
  await sealedCase("wrong key", k, good, { "0": newChannelKey() });
  await sealedCase("wrong owner", k, await sealPlain(other, b.n, plain));
  await sealedCase("another owner named", k, good, access.keys, other.pk);
  await sealedCase("statement n changed", k, { ...good, n: good.n + 1 });
  await sealedCase("statement hash changed", k, { ...good, hash: good.hash.replace(/^./, (c) => (c === "A" ? "B" : "A")) });
  await sealedCase("sig of another", k, { ...good, sig: (await sealPlain(owner, b.n, plain)).sig });
  const flipped = good.ct.slice(0, -2) + (good.ct.at(-2) === "A" ? "B" : "A") + good.ct.at(-1);
  await sealedCase("ct changed", k, { ...good, ct: flipped });
  const bad = await sealPlain(owner, b.n, plain);
  const forgedHash = { ...bad, hash: await digest(enc.encode("other")) };
  const forged = await sign(owner, { what: "channel-snapshot", room: ROOM, n: forgedHash.n, e: 0, hash: forgedHash.hash, sealed: await digest(enc.encode(`${bad.iv}.${bad.ct}`)) });
  await sealedCase("bad hash, signed", k, { ...forgedHash, sig: forged.sig });
  await sealedCase("outgrown", k, await sealPlain(owner, b.n, canonical({ v: 8, room: ROOM, base: { ...toWire(b), skipped: true, folded: 1 } })));
  await sealedCase("other room", k, await sealPlain(owner, b.n, canonical({ v: 8, room: "cd".repeat(16), base: toWire(b) })));
  await sealedCase("not json", k, await sealPlain(owner, b.n, "{not json"));
  await sealedCase("byte order mark", k, await sealPlain(owner, b.n, `\ufeff${plain}`));
  await sealedCase("oversized", k, await sealPlain(owner, b.n, plain + " ".repeat(64 * 1024 * 1024 + 1 - enc.encode(plain).length)));
  await sealedCase("at the cap", k, await sealPlain(owner, b.n, plain + " ".repeat(64 * 1024 * 1024 - enc.encode(plain).length)));
  await sealedCase("not well formed", k, { ...good, e: -1 });
}
// wellFormedWire on its own, and baseFromWire on odd stored bases.
const wireChecks: unknown[] = [];
for (const [k, b] of small.slice(8, 12)) {
  for (const [name, make] of variants) {
    const w = json((make(b) as { base: unknown }).base);
    wireChecks.push({ case: k, name, n: b.n, wire: w, wellFormed: wellFormedWire(w, b.n), kept: ((x) => (x === null ? null : same(x, b) ? "base" : x))(json(baseFromWire(w))) });
  }
}
// Envelopes: one real snapshot, changed in every way the shape check looks at.
const env = (await sealSnapshot(owner, access, small[0]![1]))!;
const envelopes: unknown[] = [];
for (const x of [
  env,
  { ...env, n: 0 },
  { ...env, n: 1.5 },
  { ...env, n: Number.MAX_SAFE_INTEGER + 1 },
  { ...env, e: -1 },
  { ...env, e: "0" },
  { ...env, iv: 5 },
  { ...env, ct: "" },
  { ...env, ct: "c".repeat(1536 * 1024) },
  { ...env, ct: "c".repeat(1536 * 1024 + 1) },
  { ...env, hash: undefined },
  { ...env, sig: null },
  null,
  [],
  "snapshot",
]) {
  envelopes.push({ x: json(x), wellFormed: wellFormedSnapshot(x) });
}
const readable = [5, 6, 7, 8, 9, "8", null].map((v) => ({ v, ok: readableWire(v) }));

const out = { ownerPk: owner.pk, keys: access.keys, sealedCases, nameRanges, records, delegations, newest, settings, wires, snapshots, wireChecks, envelopes, readable };
await Bun.write(new URL("records_i.json.gz", dir), Bun.gzipSync(enc.encode(JSON.stringify(out)), { level: 9 }));
console.log(
  `${records.length} records, ${delegations.length} delegations, ${newest.length} newest, ${settings.length} settings, ${wires.length} wires, ${snapshots.length} snapshots, ${sealedCases.length} sealed, ${wireChecks.length} wire checks, ${envelopes.length} envelopes`,
);
