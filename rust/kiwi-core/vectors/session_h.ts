// Writes session_h.json.gz: what the TypeScript answers for the pure functions a hosted seat's
// session needs. tests/session_h_vectors.rs runs the Rust ports over the same inputs and must
// answer the same.
//
// - wire: wellFormed, wellFormedEvent, isEvent (eventCheck), rasterAttachment, fileAttachment,
//   received (client/history.ts) and decodedWhole, over payloads made from the messages
//   recorded in fold.json.gz, the newer-ops fixture log, and mutations of both (malformed ones
//   included).
// - rosterOf (state/types.ts) over member records made from the rosters in fold.json.gz.
// - poisoned and strangers (src/agent/state.ts; not exported, so read from its source).
// - private rooms (private-room.ts): settleSeal, openBaseRooms and openLetter over rooms sealed
//   here with the real TS crypto (fresh keys each run), for members, outsiders and no key.
//
// Run from the repo root: bun rust/kiwi-core/vectors/session_h.ts
import { readFileSync } from "node:fs";
import { received } from "../../../packages/core/src/client/history.ts";
import { newChannelKey, newRoomId, seal, sealTo } from "../../../packages/core/src/crypto.ts";
import { b64url, fromB64url } from "../../../packages/core/src/bytes.ts";
import { generateIdentity, verify, type Identity } from "../../../packages/core/src/identity.ts";
import { decodedWhole, type Message } from "../../../packages/core/src/protocol.ts";
import { fileAttachment, isEvent, rasterAttachment, wellFormed, wellFormedEvent } from "../../../packages/core/src/protocol-checks.ts";
import { ChannelCore } from "../../../packages/core/src/client/core.ts";
import { keptSeals, openBaseRooms, openLetter, settleSeal, type RoomCache } from "../../../packages/core/src/private-room.ts";
import type { RoomMeta, RoomSeal } from "../../../packages/core/src/room-rules.ts";
import { fold, rosterOf, type FoldBase, type Roster } from "../../../packages/core/src/state.ts";

const root = new URL("../../../", import.meta.url);
const dir = new URL("./", import.meta.url);
const json = (x: unknown): string => JSON.stringify(x, (_k, v) => (v instanceof Map ? [...v.entries()] : v instanceof Set ? [...v] : v));
const plain = <T>(x: T): T => JSON.parse(json(x)) as T;
const undef = <T>(x: T | undefined): T | null => (x === undefined ? null : x);

type Case = { test: string; messages: Message[]; roster: Roster; now: number; roomsFloor: never; guardFloor: never; base?: FoldBase };
const cases = JSON.parse(new TextDecoder().decode(Bun.gunzipSync(await Bun.file(new URL("fold.json.gz", dir)).bytes()))) as Case[];

// A tiny deterministic generator, so a rerun picks the same cases.
let seed = 7;
const rand = (): number => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);

// ---------- wire ----------

const payloadOf = (m: Message): Record<string, unknown> => {
  const { seq: _s, rts: _r, rocc: _o, sigOk: _g, newer, opened: _p, proven: _v, sealed: _d, lean: _l, ...rest } = m as Message & Record<string, unknown>;
  return { ...rest, ...(newer ? { ev: newer } : {}) };
};

const payloads: { p: unknown; seq: number; rts?: number; sigOk: boolean; rocc?: string; from: string }[] = [];
const seen = new Set<string>();
const addPayload = (p: unknown, seq: number, rts: number | undefined, sigOk: boolean, rocc: string | undefined, from: string) => {
  const key = json(p);
  if (seen.has(key)) return;
  seen.add(key);
  payloads.push({ p, seq, ...(rts !== undefined ? { rts } : {}), sigOk, ...(rocc !== undefined ? { rocc } : {}), from });
};

// The newer-ops fixture: a signed log with two ops this build doesn't know.
const fixture = JSON.parse(readFileSync(new URL("test/fixtures/newer-ops-log.json", root), "utf8")) as { log: { seq: number; rts: number; payload: unknown }[] };
const verified: { p: unknown; sigOk: boolean }[] = [];
for (const row of fixture.log) {
  const sigOk = await verify(row.payload as never);
  verified.push({ p: row.payload, sigOk });
  addPayload(row.payload, row.seq, row.rts, sigOk, undefined, "newer-ops");
}

// Recorded messages: every one with attachments, a newer op or an occupant, then a sample.
const recorded: Message[] = [];
for (const c of cases) for (const m of c.messages) recorded.push(m);
for (const m of recorded) {
  const special = m.imgs || m.files || m.newer || m.rocc;
  if (special || rand() < 0.12) addPayload(payloadOf(m), m.seq, m.rts, m.sigOk, m.rocc, "fold");
}

// Mutations: each event field broken several ways, and each payload clause broken.
const LONG = "a".repeat(600);
const breaks: unknown[] = [undefined, null, "x", "", "  ", "two\nlines", 0, -1, 1.5, 2 ** 60, true, [], {}, LONG, [1], ["x"]];
const events = new Map<string, Record<string, unknown>[]>();
for (const m of recorded) {
  const ev = (m.ev ?? m.newer) as Record<string, unknown> | undefined;
  if (!ev) continue;
  const list = events.get(String(ev.op)) ?? [];
  if (list.length < 3) list.push(ev);
  events.set(String(ev.op), list);
}
const base = (over: Record<string, unknown>) => ({ v: 1, id: "m-1", from: "ana", kind: "msg", body: "hi", ts: 1_760_000_000_000, ...over });
for (const [op, list] of events) {
  for (const ev of list) {
    for (const k of Object.keys(ev)) {
      if (k === "op") continue;
      for (const b of breaks) {
        if (rand() > 0.35) continue;
        const e = { ...ev } as Record<string, unknown>;
        if (b === undefined) delete e[k];
        else e[k] = b;
        addPayload(base({ kind: "event", body: op, ev: e }), 50, 1_760_000_000_500, true, undefined, `mutate ${op}.${k}`);
      }
    }
  }
}
for (const op of ["Evidence", "a/b", "../x", "x..y", "-x", "", "a".repeat(41), "a".repeat(40), "work.pass", 7, null]) addPayload(base({ kind: "event", body: "", ev: { op } }), 51, undefined, true, undefined, "newer op names");
addPayload(base({ kind: "event", body: "", ev: [1] }), 52, undefined, true, undefined, "array event");
addPayload(base({ kind: "event", body: "" }), 52, undefined, true, undefined, "event without ev");

const blob = "ab".repeat(32);
const key43 = "k".repeat(43);
const imgs = [
  { name: "a.png", mime: "image/png", data: "iVBORw0KGgo=" },
  { name: "a.svg", mime: "image/svg+xml", data: "PHN2Zz4=" },
  { name: "r.jpg", mime: "image/jpeg", ref: { id: blob, key: key43, size: 1024 } },
  { name: "big.jpg", mime: "image/jpeg", ref: { id: blob, key: key43, size: 300 * 1024 } },
  { name: "bad.webp", mime: "image/webp", ref: { id: "AB".repeat(32), key: key43, size: 1 } },
  { name: "null.gif", mime: "image/gif", data: null },
  { mime: "image/png", data: "x" },
  "not an image",
  null,
  { name: "half.gif", mime: "image/gif", ref: { id: blob, key: key43, size: 1.5 } },
];
const files = [
  { name: "plan.pdf", mime: "application/pdf", size: 10, pieces: [{ id: blob, key: key43, size: 10 }] },
  { name: "two.bin", mime: "application/octet-stream", size: 1024 * 1024 + 5, pieces: [{ id: blob, key: key43, size: 1024 * 1024 }, { id: blob, key: key43, size: 5 }] },
  { name: "short.bin", mime: "x/y", size: 1024 * 1024 + 5, pieces: [{ id: blob, key: key43, size: 1024 * 1024 + 5 }] },
  { name: "  ", mime: "x/y", size: 3, pieces: [{ id: blob, key: key43, size: 3 }] },
  { name: "n".repeat(256), mime: "x/y", size: 3, pieces: [{ id: blob, key: key43, size: 3 }] },
  { name: "m", mime: "", size: 3, pieces: [{ id: blob, key: key43, size: 3 }] },
  { name: "zero", mime: "x/y", size: 0, pieces: [] },
  { name: "huge", mime: "x/y", size: 26 * 1024 * 1024, pieces: [] },
  { name: "f", mime: "x/y", size: 3, pieces: [{ id: blob, key: "short", size: 3 }] },
  { name: "f", mime: "x/y", size: 3, pieces: [{ id: blob, key: key43, size: 3.0 }] },
  42,
];
const attachments = [...imgs, ...files].map((x) => ({ x: undef(x as unknown), raster: rasterAttachment(x), file: fileAttachment(x) }));
const payloadEdges: [string, Record<string, unknown>][] = [
  ["mixed images", { imgs }],
  ["only bad images", { imgs: [imgs[1], imgs[6]] }],
  ["images not a list", { imgs: { name: "a.png" } }],
  ["mixed files", { files }],
  ["only bad files", { files: [files[2]] }],
  ["claims its own rts and rocc", { rts: 5, rocc: "spoof" }],
  ["claims seq and sigOk", { seq: 999, sigOk: false }],
  ["carries newer itself", { newer: { op: "evidence" } }],
  ["a room and a task", { room: "ops", task: 3 }],
  ["v 2", { v: 2 }],
  ["no id", { id: undefined }],
  ["long from", { from: LONG }],
  ["odd kind", { kind: "shout" }],
  ["ts a string", { ts: "now" }],
  ["ts past dates", { ts: 9e15 }],
  ["ts fractional", { ts: 1_760_000_000_000.5 }],
  ["ops 0", { ops: 0 }],
  ["ops 36", { ops: 36 }],
  ["to many", { to: Array.from({ length: 51 }, (_, i) => `p${i}`) }],
  ["to", { to: ["ana", "bo"] }],
  ["re", { re: [1, 2] }],
  ["re negative", { re: [-1] }],
  ["room upper", { room: "Ops" }],
  ["task 0", { task: 0 }],
  ["dm false", { dm: false }],
  ["dm", { dm: true }],
  ["side", { side: true }],
  ["pick without re", { pick: true }],
  ["pick", { pick: true, re: [4] }],
  ["block", { block: { th: "A".repeat(22), id: "b".repeat(22) } }],
  ["block bad", { block: { th: "A", id: "b".repeat(22) } }],
  ["esc", { esc: true, kind: "ask" }],
  ["esc false", { esc: false }],
  ["handoff", { esc: true, handoff: { url: "https://example.com/x", vendor: "acme", expiresAt: 1_760_000_600_000 } }],
  ["handoff no esc", { handoff: { url: "https://example.com/x", vendor: "acme", expiresAt: 1 } }],
  ["handoff http", { esc: true, handoff: { url: "http://example.com/x", vendor: "acme", expiresAt: 1 } }],
  ["handoff mode", { esc: true, handoff: { url: "https://example.com/x", vendor: "acme", expiresAt: 1, mode: "popup" } }],
  ["choices", { esc: true, choices: ["Yes", "No"] }],
  ["choices same", { esc: true, choices: ["Yes", " yes "] }],
  ["choices one", { esc: true, choices: ["Yes"] }],
  ["choices with handoff", { esc: true, choices: ["Yes", "No"], handoff: { url: "https://example.com/x", vendor: "acme", expiresAt: 1 } }],
  ["holds", { esc: true, holds: [3, 4] }],
  ["holds empty", { esc: true, holds: [] }],
  ["decision", { esc: true, decision: "taste" }],
  ["decision odd", { esc: true, decision: "mood" }],
  ["area", { esc: true, area: "billing" }],
  ["area padded", { esc: true, area: " billing" }],
  ["step", { esc: true, holds: [2], step: { why: "creds", needsPerson: "only you can", do: ["log in"] } }],
  ["step with links", { esc: true, holds: [2], step: { why: "creds", needsPerson: "only you", links: ["https://example.com/a"] } }],
  ["step nothing to do", { esc: true, holds: [2], step: { why: "creds", needsPerson: "only you" } }],
  ["step without holds", { esc: true, step: { why: "creds", needsPerson: "only you", run: ["make"] } }],
  ["check", { esc: true, choices: ["Pass", "Fail"], holds: [2], check: { task: 2, what: "x", how: "y" } }],
  ["stepReply done", { re: [3], stepReply: { outcome: "done", output: "ok" } }],
  ["stepReply cant", { re: [3], stepReply: { outcome: "cant", reason: "no access" } }],
  ["stepReply cant no reason", { re: [3], stepReply: { outcome: "cant" } }],
  ["stepReply no re", { stepReply: { outcome: "done" } }],
  ["perm", { re: [3], perm: { ask: "a1", by: "ana", choice: "allow" } }],
  ["settled", { re: [3], settled: "timeout" }],
  ["settled odd", { re: [3], settled: "later" }],
  ["permission without esc", { permission: { tool: "Bash" } }],
];
for (const [what, over] of payloadEdges) {
  const p = base(over) as Record<string, unknown>;
  for (const k of Object.keys(p)) if (p[k] === undefined) delete p[k];
  addPayload(p, 60, 1_760_000_000_900, true, what === "a room and a task" ? "occ-1" : undefined, `edge ${what}`);
}

const wire = payloads.map(({ p, seq, rts, sigOk, rocc, from }) => {
  const ok = wellFormed(p);
  const ev = p && typeof p === "object" ? (p as { ev?: unknown }).ev : undefined;
  return {
    from,
    p,
    seq,
    ...(rts !== undefined ? { rts } : {}),
    sigOk,
    ...(rocc !== undefined ? { rocc } : {}),
    wellFormed: ok,
    ...(ev !== undefined ? { ev: { wellFormed: wellFormedEvent(ev), isEvent: isEvent(ev as never) } } : {}),
    ...(ok ? { received: plain(received(p, seq, rts, sigOk, rocc)) } : {}),
  };
});

const whole = [
  { head: 0, seqs: [] },
  { head: 3, seqs: [1, 2, 3] },
  { head: 3, seqs: [1, 2] },
  { head: 3, seqs: [2, 3, 4] },
  { head: 2, seqs: [1, 3] },
  { head: 1, seqs: [1] },
].map((w) => ({ ...w, whole: decodedWhole({ head: w.head, messages: w.seqs.map((seq) => ({ seq })) }) }));

// ---------- rosterOf ----------

const rosters: unknown[] = [];
const rosterSeen = new Set<string>();
cases.forEach((c, ci) => {
  const key = json(c.roster);
  if (rosterSeen.has(key)) return;
  rosterSeen.add(key);
  const members = c.roster.map((r, i) => ({
    ...r,
    xpk: `x-${ci}-${i}`,
    ...((ci + i) % 4 === 3 ? { unverified: true } : {}),
    ...((ci + i) % 5 === 1 ? { readOnly: true, person: "pp", device: { label: "laptop", as: "computer" } } : {}),
    ...((ci + i) % 7 === 2 && r.addsAgents === undefined ? { addsAgents: false, managesAgents: false } : {}),
    ...((ci + i) % 9 === 4 ? { signedBy: "owner", from: { pk: "cpk", label: "desk" } } : {}),
  }));
  rosters.push({ members, roster: plain(rosterOf(members as never)) });
});

// ---------- poisoned, strangers ----------

const source = readFileSync(new URL("src/agent/state.ts", root), "utf8");
const grab = (re: RegExp): string => {
  const m = re.exec(source);
  if (!m) throw new Error(`no ${re} in src/agent/state.ts`);
  return m[0];
};
const snippet = [grab(/const NOT_A_MEMBER = [^\n]*\n/), grab(/function poisoned\([\s\S]*?\n}\n/), grab(/function strangers\([\s\S]*?\n}\n/)].join("\n");
const js = new Bun.Transpiler({ loader: "ts" }).transformSync(`${snippet}\nglobalThis.__sessionRules = { poisoned, strangers };\n`);
new Function(js)();
const { poisoned, strangers } = (globalThis as unknown as { __sessionRules: { poisoned: (b: FoldBase, r: Roster) => boolean; strangers: (r: Iterable<readonly [number, string]>, after: number) => boolean } }).__sessionRules;

const session: unknown[] = [];
cases.forEach((c, ci) => {
  if (ci % 9 !== 0) return;
  const people = c.roster.filter((r) => !r.owner);
  const dropped = people.length ? people[ci % people.length]! : undefined;
  const short = dropped ? c.roster.filter((r) => r !== dropped) : c.roster;
  let kept: FoldBase | undefined;
  let state;
  try {
    state = fold(structuredClone(c.messages), short, c.now, c.roomsFloor, c.guardFloor, null, (b) => (kept = plain(b)));
  } catch {
    return;
  }
  const rejected = [...state.rejected.entries()];
  const baseRejected = kept?.rejected ?? [];
  const seqs = c.messages.map((m) => m.seq);
  const top = seqs.length ? Math.max(...seqs) : 0;
  const afters = [-1, 0, Math.floor(top / 2), top];
  const asComputer = dropped ? [...short, { ...dropped, kind: "computer" as const }] : c.roster;
  const rosterVariants = [c.roster, short, asComputer];
  session.push({
    rejected,
    baseRejected,
    strangers: afters.map((after) => [after, strangers(rejected, after), strangers(baseRejected, after)]),
    poisoned: rosterVariants.map((roster) => ({ roster, poisoned: poisoned({ ...(kept as FoldBase), rejected: baseRejected }, roster) })),
  });
});
// The rule's edges, by hand.
const people: Roster = [
  { name: "human", pk: "p0", owner: true, at: 0, active: true, kind: "human" },
  { name: "gentle", pk: "p1", owner: false, at: 1, active: true },
  { name: "laptop", pk: "p2", owner: false, at: 2, active: true, kind: "computer" },
];
for (const rejected of [
  [[3, "gentle isn't a member"]],
  [[3, "laptop isn't a member"]],
  [[3, " isn't a member"]],
  [[3, "not signed by gentle's key"]],
  [[3, "gentle isn't a membe"]],
  [[3, "stranger isn't a member"], [9, "not signed by x"]],
] as [number, string][][])
  session.push({
    rejected,
    baseRejected: rejected,
    strangers: [2, 3, 8, 9].map((after) => [after, strangers(rejected, after), strangers(rejected, after)]),
    poisoned: [{ roster: people, poisoned: poisoned({ rejected } as FoldBase, people) }],
  });

// ---------- private rooms ----------

const enc = new TextEncoder();
const boxInfo = (channel: string, id: string, n: number): string => `mc/room/${channel}/${id}/${n}`;
const bound = (channel: string, id: string, n: number): string => `${channel}/room/${id}/${n}`;
const digest = (channel: string, s: Omit<RoomSeal, "proof">): Uint8Array<ArrayBuffer> =>
  new Uint8Array(enc.encode(JSON.stringify(["kiwi-room-seal", channel, s.id, s.n, [...s.keys].sort(), s.meta.iv, s.meta.ct])));
const prove = async (channel: string, s: Omit<RoomSeal, "proof">, key: string): Promise<string> => {
  const k = await crypto.subtle.importKey("raw", fromB64url(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(new Uint8Array(await crypto.subtle.sign("HMAC", k, digest(channel, s))));
};

const ids: Record<string, Identity> = {};
for (const name of ["own", "bo", "cy", "di", "eve"]) ids[name] = await generateIdentity(name);
const own = ids.own!;
const roster: Roster = [
  { name: "own", pk: own.pk, owner: true, at: 0, active: true, kind: "human" },
  ...["bo", "cy", "di"].map((n, i) => ({ name: n, pk: ids[n]!.pk, owner: false, at: i + 1, active: true, kind: "agent" as const })),
];
const T0 = 1_770_000_000_000;

interface SealOpts {
  proofKey?: string | null;
  meta?: unknown;
  keys?: string[];
  n?: number;
  noRotate?: boolean;
  prev?: string | null;
}

class Room {
  id = newRoomId();
  n = 0;
  key = "";
  meta: RoomMeta = { name: "", members: [] };
  keysHistory: Record<number, string> = {};
  constructor(
    readonly s: Scenario,
    id?: string,
  ) {
    if (id) this.id = id;
  }

  async seal(name: string, who: string[], extra: Pick<RoomMeta, "dm" | "self"> = {}, o: SealOpts = {}): Promise<void> {
    const replaces = this.n ? this.key : undefined;
    const n = o.n ?? this.n + 1;
    if (!o.noRotate) {
      this.n = n;
      this.key = newChannelKey();
      this.keysHistory[n] = this.key;
    }
    this.meta = { name, members: who.map((w) => ({ name: w, pk: ids[w]!.pk })), ...extra };
    const keys = o.keys ?? (await Promise.all(who.map((w) => sealTo(ids[w]!.xpk!, this.key, boxInfo(this.s.channel, this.id, n))))).sort();
    const prev = o.prev === null ? undefined : (o.prev ?? replaces);
    const meta = o.meta ?? (prev ? { ...this.meta, prev } : this.meta);
    const sealed = { id: this.id, n, keys, meta: await seal(this.key, bound(this.s.channel, this.id, n), meta) };
    const proofKey = o.proofKey === null ? undefined : (o.proofKey ?? replaces);
    const ev = proofKey ? { ...sealed, proof: await prove(this.s.channel, sealed, proofKey) } : sealed;
    this.s.post({ kind: "event", body: "made a private room", ev: { op: "room.seal", ...ev } });
  }

  async rename(name: string, o: { meta?: unknown; proofKey?: string } = {}): Promise<void> {
    this.meta = { ...this.meta, name };
    const keys = (await Promise.all(this.meta.members.map((w) => sealTo(ids[w.name]!.xpk!, this.key, boxInfo(this.s.channel, this.id, this.n))))).sort();
    const sealed = { id: this.id, n: this.n, keys, meta: await seal(this.key, bound(this.s.channel, this.id, this.n), o.meta ?? this.meta) };
    this.s.post({ kind: "event", body: "changed a private room", ev: { op: "room.seal", ...sealed, proof: await prove(this.s.channel, sealed, o.proofKey ?? this.key) } });
  }

  async letter(from: string, body: string): Promise<void> {
    const inner = { v: 1, id: `l-${this.s.messages.length}`, from, kind: "msg", body, room: this.id, ts: T0 + this.s.messages.length, pk: ids[from]!.pk };
    const letter = { room: this.id, n: this.n, ...(await seal(this.key, bound(this.s.channel, this.id, this.n), inner)) };
    this.s.post({ kind: "event", body: "A message in a private room.", ev: { op: "room.msg", ...letter } });
  }
}

class Scenario {
  channel = newRoomId();
  messages: Record<string, unknown>[] = [];
  constructor(readonly name: string) {}
  post(m: Record<string, unknown>): void {
    const seq = this.messages.length + 1;
    this.messages.push({ v: 1, id: `${this.name}-${seq}`, from: "own", ts: T0 + seq, ...m, seq, rts: T0 + seq, sigOk: true, pk: own.pk });
  }
  room(id?: string): Room {
    return new Room(this, id);
  }
}

const scenarios: { s: Scenario; order?: number[] }[] = [];
{
  const s = new Scenario("rotation");
  s.post({ kind: "event", body: "a room", ev: { op: "room.create", id: "ops", name: "ops" } });
  const r = s.room();
  await r.seal("plans", ["own", "bo"]);
  await r.letter("own", "first");
  await r.rename("plans-2");
  await r.rename("plans-3");
  await r.seal("plans", ["own", "cy"]);
  await r.letter("cy", "second");
  await r.rename("plans-4");
  await r.seal("plans", ["own", "bo", "cy", "di"]);
  await r.letter("di", "third");
  scenarios.push({ s });
}
{
  const s = new Scenario("late");
  const r = s.room();
  await r.seal("long", ["own", "cy"]);
  for (let i = 0; i < 20; i++) await r.rename(`long-${i}`);
  await r.seal("long", ["own"]);
  await r.seal("long", ["own", "di"]);
  await r.letter("own", "for di");
  scenarios.push({ s });
}
{
  const s = new Scenario("forged");
  const r = s.room();
  await r.seal("safe", ["own", "bo"]);
  const key1 = r.key;
  const forger = s.room(r.id);
  await forger.seal("taken", ["own", "eve"], {}, { proofKey: null });
  await forger.seal("taken", ["own", "eve"], {}, { n: 2, proofKey: newChannelKey() });
  const skip = s.room(r.id);
  skip.n = 2;
  await skip.seal("skip", ["own", "bo"], {}, { proofKey: key1, prev: key1 });
  const wrongPrev = s.room(r.id);
  wrongPrev.n = 1;
  await wrongPrev.seal("prev", ["own", "bo"], {}, { proofKey: key1, prev: newChannelKey() });
  await r.seal("safe", ["own", "bo", "cy"]);
  await r.letter("bo", "still safe");
  scenarios.push({ s });
}
{
  const s = new Scenario("meta");
  const members = [{ name: "own", pk: own.pk }];
  const bad: [string, unknown][] = [
    ["dm and self", { name: "", members, dm: true, self: true }],
    ["long name", { name: "n".repeat(81), members }],
    ["no members", { name: "x", members: [] }],
    ["long pk", { name: "x", members: [{ name: "own", pk: "p".repeat(65) }] }],
    ["prev null", { name: "x", members, prev: null }],
    ["empty name", { name: "", members }],
    ["dm named", { name: "x", members, dm: true }],
    ["not an object", ["x"]],
    ["dm 1", { name: "y", members, dm: 1, extra: "kept out" }],
  ];
  for (const [, meta] of bad) await s.room().seal("x", ["own"], {}, { meta });
  const r = s.room();
  await r.seal("good", ["own", "bo"]);
  await r.rename("bad", { meta: { name: "", members } });
  await r.rename("good again");
  scenarios.push({ s });
}
{
  const s = new Scenario("dm");
  await s.room().seal("", ["own", "bo"], { dm: true });
  await s.room().seal("", ["own"], { self: true });
  scenarios.push({ s });
}
{
  const s = new Scenario("boxes");
  const r = s.room();
  const wrongInfo = await sealTo(ids.bo!.xpk!, newChannelKey(), boxInfo("other", r.id, 1));
  r.n = 0;
  const key = newChannelKey();
  const good = await sealTo(ids.bo!.xpk!, key, boxInfo(s.channel, r.id, 1));
  const ownBox = await sealTo(own.xpk!, key, boxInfo(s.channel, r.id, 1));
  r.key = key;
  r.n = 1;
  r.keysHistory[1] = key;
  await r.seal("boxes", ["own", "bo"], {}, { noRotate: true, n: 1, keys: ["garbage", "a.b.c", wrongInfo, good, ownBox], proofKey: null });
  await r.letter("bo", "in the box");
  scenarios.push({ s });
}
{
  const s = new Scenario("unanchored");
  const r = s.room();
  r.n = 1;
  r.key = newChannelKey();
  await r.seal("orphan", ["own", "bo"]);
  const p = s.room();
  await p.seal("proved first", ["own", "bo"], {}, { proofKey: newChannelKey() });
  scenarios.push({ s });
}
{
  const s = new Scenario("shuffled");
  const r = s.room();
  await r.seal("a", ["own", "bo"]);
  await r.rename("b");
  await r.seal("c", ["own", "bo"]);
  await r.rename("d");
  scenarios.push({ s, order: [3, 1, 2, 0, 3, 1] });
}

const viewers: [string, string | undefined][] = [
  ["own", own.xsk],
  ["bo", ids.bo!.xsk],
  ["cy", ids.cy!.xsk],
  ["di", ids.di!.xsk],
  ["eve", ids.eve!.xsk],
  ["none", undefined],
];

const cacheFor = (channel: string, xsk: string | undefined): RoomCache => ({
  roomId: channel,
  identity: xsk ? { xsk } : {},
  roomKeys: new Map(),
  roomNow: new Map(),
  roomSeals: new Map(),
  sealSteps: new Map(),
});
const snapshot = (c: RoomCache) =>
  plain({
    roomKeys: c.roomKeys,
    roomNow: c.roomNow,
    roomSeals: c.roomSeals,
    sealSteps: c.sealSteps,
  });

const rooms: unknown[] = [];
for (const { s, order } of scenarios) {
  const seals = s.messages.filter((m) => (m.ev as { op: string }).op === "room.seal");
  const settleOrder = order ? order.map((i) => seals[i]!) : s.messages;
  const runs: unknown[] = [];
  for (const [who, xsk] of viewers) {
    const c = cacheFor(s.channel, xsk);
    const out: unknown[] = [];
    for (const m of settleOrder) out.push(plain(await settleSeal(c, m as unknown as Message)));
    const letters: unknown[] = [];
    for (const m of s.messages) {
      const ev = m.ev as { op: string; room: string; n: number; iv: string; ct: string };
      if (ev.op !== "room.msg") continue;
      const key = c.roomKeys.get(`${ev.room}/${ev.n}`);
      const wrong = [...c.roomKeys.values()].find((k) => k !== key) ?? newChannelKey();
      letters.push({ letter: ev, key: undef(key), opened: key ? undef(await openLetter(s.channel, ev, key)) : null, wrong, openedWrong: await openLetter(s.channel, ev, wrong), openedOtherN: key ? await openLetter(s.channel, { ...ev, n: ev.n + 1 }, key) : null });
    }
    runs.push({ who, xsk: undef(xsk), out, cache: snapshot(c), letters });
  }

  // A base, folded from what the owner settled, opened afresh by each viewer.
  const ownCache = cacheFor(s.channel, own.xsk);
  const settled: Message[] = [];
  for (const m of s.messages) settled.push(await settleSeal(ownCache, m as unknown as Message));
  let base: FoldBase | undefined;
  fold(structuredClone(settled), roster, T0 + 10_000_000, undefined, undefined, null, (b) => (base = plain(b)));
  const bases: unknown[] = [];
  if (base) {
    const marked = plain(base);
    marked.rooms = marked.rooms.map((r) => (r.members ? { ...r, dm: true as const } : r));
    for (const [label, b] of [
      ["base", base],
      ["dm marked", marked],
    ] as const) {
      for (const [who, xsk] of viewers) {
        for (const live of [0, 2]) {
          const c = cacheFor(s.channel, xsk);
          for (const m of s.messages.filter((x) => (x.ev as { op: string }).op === "room.seal").slice(-live || s.messages.length)) if (live) await settleSeal(c, m as unknown as Message);
          const opened = plain(await openBaseRooms(c, structuredClone(b)));
          bases.push({ label, who, xsk: undef(xsk), live: live ? s.messages.filter((x) => (x.ev as { op: string }).op === "room.seal").slice(-live) : [], base: b, opened: { secret: opened.secret, rooms: opened.rooms }, cache: snapshot(c) });
        }
      }
    }
  }
  rooms.push({ scenario: s.name, channel: s.channel, messages: s.messages, order: order ?? null, runs, bases });
}

const seatOf = (name: string) => ({ name, pk: `pk-${name}` });
const listed = (seq: number, op: "room.create" | "room.members", names: string[], kind: { dm?: true; self?: true } = {}) => ({ message: { v: 1, id: `m${seq}`, seq, from: "own", kind: "event", ts: 1, body: "", sigOk: true, ev: { op, id: "r1", name: "", members: names.map(seatOf), ...kind } } });
const leftBy = (seq: number, from: string) => ({ message: { v: 1, id: `m${seq}`, seq, from, kind: "event", ts: 1, body: "", sigOk: true, ev: { op: "room.leave", id: "r1" } } });
const savedAt = (n: number, names: string[] | null) => ({ base: { n, rooms: [{ id: "r1", name: "", createdBy: "own", at: 1, ...(names ? { members: names.map(seatOf) } : {}) }] } });
type Learned = ReturnType<typeof listed> | ReturnType<typeof leftBy> | ReturnType<typeof savedAt>;
const learnings: [string, Learned[]][] = [
  ["taken out, then the older list", [listed(9, "room.members", ["own", "bo"]), listed(3, "room.create", ["own", "bo", "cy"])]],
  ["taken in, then the older list", [listed(9, "room.members", ["own", "bo", "cy"]), listed(5, "room.members", ["own", "bo"])]],
  ["in again, then the old leaving", [listed(9, "room.members", ["own", "bo"]), leftBy(5, "own"), listed(3, "room.create", ["own"])]],
  ["left, then the older list", [listed(5, "room.members", ["own", "bo"]), leftBy(9, "own"), listed(3, "room.create", ["own"])]],
  ["the leaving before any list", [leftBy(9, "own"), listed(3, "room.create", ["own"]), listed(12, "room.members", ["own", "bo"])]],
  ["without us, then with us again, then the older one", [listed(9, "room.members", ["own", "bo"]), listed(6, "room.members", ["bo"])]],
  ["someone else left, in order and back", [listed(3, "room.create", ["own", "bo", "cy"]), leftBy(5, "bo"), listed(7, "room.members", ["own", "bo", "cy"])]],
  ["someone else left, the older list last", [leftBy(5, "bo"), listed(3, "room.create", ["own", "bo", "cy"])]],
  ["made again under the same id, then the first one", [listed(9, "room.create", ["own", "cy"]), listed(3, "room.create", ["own", "bo"], { dm: true })]],
  ["nobody leaves a direct message", [listed(3, "room.create", ["own", "bo"], { dm: true }), leftBy(5, "own"), leftBy(6, "bo")]],
  ["a kind stays through a change", [listed(3, "room.create", ["own"], { self: true }), listed(5, "room.members", ["own", "bo"])]],
  ["an older saved state", [listed(9, "room.members", ["own", "bo"]), savedAt(7, ["own", "cy"])]],
  ["a newer saved state", [listed(5, "room.members", ["own", "bo"]), savedAt(7, ["own", "cy"]), listed(6, "room.members", ["own"]), listed(8, "room.members", ["own", "di"])]],
  ["left after the saved state", [savedAt(7, ["own", "bo", "cy"]), leftBy(8, "bo"), leftBy(6, "cy"), leftBy(9, "own")]],
  ["a room for everyone", [savedAt(7, null)]],
];
const lists = learnings.map(([label, steps]) => {
  const core = new ChannelCore({ roomId: "ROOM" } as never, "", { name: "own" } as never);
  return {
    label,
    steps: steps.map((step) => {
      if ("base" in step) core.learnBase(step.base as never);
      else core.learnRoom(step.message as never);
      return { ...step, memberRooms: plain(core.memberRooms), publicRooms: [...core.publicRooms] };
    }),
  };
});

const kept = [
  [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 2, 2, 3, 3, 3],
  [],
  [5],
  [1, 2, 1, 2, 1, 2],
].map((ns) => ({ ns, kept: keptSeals(ns.map((n, i) => ({ n, i })), (x) => x.n).map((x) => x.i) }));

const out = { wire, attachments, whole, rosters, session, rooms, lists, kept, verified };
const text = json(out);
await Bun.write(new URL("session_h.json.gz", dir), Bun.gzipSync(new TextEncoder().encode(text), { level: 9 }));
const roomRuns = rooms.reduce((n: number, r) => n + (r as { runs: unknown[] }).runs.length + (r as { bases: unknown[] }).bases.length, 0);
console.log(
  `wrote ${wire.length} payloads (${wire.filter((w) => w.wellFormed).length} well formed), ${attachments.length} attachments, ${whole.length} pages, ${rosters.length} rosters, ${session.length} session cases, ${rooms.length} room scenarios (${roomRuns} runs), ${(text.length / 1e6).toFixed(1)} MB raw`,
);
