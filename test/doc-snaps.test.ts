import { Database } from "bun:sqlite";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { DOC_COMPACT_BYTES, DOC_VERSION_EVERY_MS, type ServerFrame } from "@kiwi/core/protocol.ts";
import { GithubApp, GithubPush, githubPushFrom } from "../src/relay/github-app.ts";
import { Human } from "../src/relay/human.ts";
import { LEASE_BATCH } from "../src/relay/people.ts";
import { OPEN_POLICY, Policy, type RoomPolicy } from "../src/relay/policy.ts";
import { append, Directory, leaseTake, onClientFrame, RoomDb, type Effects, type Sql, type SqlParam } from "../src/relay/room.ts";
import { utcDay } from "../src/relay/room/limits.ts";
import { makeRelay, runRoomSync } from "../src/relay/route.ts";

setDefaultTimeout(30_000);

const OWNER = "o".repeat(43);
const MEMBER = "m".repeat(43);
const OTHER = "n".repeat(43);
const TH = "thread-aaaaaaaaaaaaaaa";
const TH2 = "thread-bbbbbbbbbbbbbbb";
const IV = "aXZpdml2aXZpdml2";
const MEMBER_ROW = "INSERT INTO members (pk, xpk, rec, rec_e, since, active, read_only) VALUES (?, ?, ?, 0, 0, 1, 0)";

const sqlOf = (db: Database): Sql => ({
  run: (q, ...p) => void db.query(q).run(...p),
  all: <T>(q: string, ...p: SqlParam[]) => db.query(q).all(...p) as T[],
});

let rooms = 0;

function room(policy: Partial<RoomPolicy> = {}) {
  const mem = new Database(":memory:");
  const db = new RoomDb(sqlOf(mem), "doc-snaps-" + ++rooms);
  db.init();
  db.set("owner_pk", OWNER);
  db.set("owner_xpk", "x".repeat(43));
  db.set("owner_sig", "s".repeat(86));
  db.set("epoch", 0);
  for (const pk of [OWNER, MEMBER, OTHER]) mem.query(MEMBER_ROW).run(pk, "x", "r");
  const relay = makeRelay(
    Layer.mergeAll(
      Layer.succeed(Human, null),
      Layer.succeed(GithubApp, null),
      Layer.succeed(GithubPush, githubPushFrom()),
      Layer.succeed(Policy, { ...OPEN_POLICY, noRateLimits: true, ...policy }),
      Layer.succeed(Directory, {
        list: async () => [],
        reserve: async () => true,
        release: async () => {},
        person: async () => ({ plan: "free" as const, blocked: false }),
        seen: async () => {},
        lease: async () => ({ grant: 0, plan: "free" as const, limit: null, remaining: null, blocked: false }),
      }),
    ),
  );
  const sent = (f: object, sender = OWNER): Effects => runRoomSync(relay, db, onClientFrame(JSON.stringify(f), sender, true));
  return { mem, db, relay, sent };
}

type Room = ReturnType<typeof room>;

const replies = (fx: Effects): ServerFrame[] => [fx.reply ?? []].flat().map((f) => JSON.parse(f) as ServerFrame);
const only = (fx: Effects): ServerFrame => {
  const all = replies(fx);
  expect(all).toHaveLength(1);
  return all[0]!;
};

const update = (id: string, th: string, ct = "dXBkYXRl") => ({ t: "doc", id, th, iv: IV, ct, e: 0 });
const snap = (id: string, th: string, upto: number, ct = "c25hcA") => ({ t: "doc.snap", id, th, upto, iv: IV, ct, e: 0 });

// What a message send in this room is refused with, to hold a doc write to the same.
function sendRefusal(r: Room, sender = MEMBER): { tag: string; message: string } {
  const out = runRoomSync(r.relay, r.db, Effect.exit(append(IV, "eA", 0, sender)));
  if (out._tag !== "Failure") return { tag: "stored", message: "" };
  const err = Cause.squash(out.cause) as { _tag?: string; message?: string };
  return { tag: err._tag ?? "", message: err.message ?? "" };
}

const coldDay = (r: Room) => r.db.set("person_lease", JSON.stringify({ day: utcDay(Date.now()), granted: 0, over: false, blocked: false, limit: null, asked: 0, decided: false }));

const leased = (r: Room) => {
  r.db.set("owner_user", "github_2");
  return r;
};

describe("a thread doc keeps its snapshots and paces the early ones (T24299)", () => {
  test("a first early snapshot from a member is kept, as an edit over 64 KiB sent straight as one needs", () => {
    const r = room();
    expect(only(r.sent(update("u1", TH), MEMBER))).toMatchObject({ t: "ack", seq: 1 });
    expect(only(r.sent(snap("s1", TH, 1, "c25hcC0x"), MEMBER))).toMatchObject({ t: "ack", id: "s1", seq: 1 });
    expect(r.db.docLog(TH)).toMatchObject({ head: 1, upto: 1, n: 0 });
    expect(r.db.docVersion(TH, 1)).toMatchObject({ th: TH, dseq: 1, ct: "c25hcC0x", snap: true });
  });

  test("a second early snapshot of the same thread within the hour is refused, with a retry time and nothing deleted", () => {
    const r = room();
    expect(only(r.sent(update("u1", TH), MEMBER))).toMatchObject({ t: "ack", seq: 1 });
    expect(only(r.sent(snap("s1", TH, 1, "c25hcC0x"), MEMBER))).toMatchObject({ t: "ack", seq: 1 });
    expect(only(r.sent(update("u2", TH), MEMBER))).toMatchObject({ t: "ack", seq: 2 });

    const second = only(r.sent(snap("s2", TH, 2, "c25hcC0y"), MEMBER));
    expect(second).toMatchObject({ t: "err", id: "s2", th: TH, tag: "TooMany" });
    expect(second).toHaveProperty("retryAfter", expect.any(Number));
    expect(r.db.docLog(TH)).toMatchObject({ head: 2, upto: 1, n: 1 });
    expect(r.db.docVersion(TH, 1)).toMatchObject({ dseq: 1, ct: "c25hcC0x" });
    expect(r.db.docSince(TH, 0).map((u) => [u.dseq, u.snap ?? false])).toEqual([
      [1, true],
      [2, false],
    ]);
    expect(r.db.docVersions(TH).map((v) => v.upto)).toEqual([1]);
  });

  test("every accepted snapshot keeps the one it replaces as a version, however close together they come", () => {
    const r = room();
    for (const n of [1, 2, 3]) {
      expect(only(r.sent(update("u" + n, TH)))).toMatchObject({ t: "ack", seq: n });
      expect(only(r.sent(snap("s" + n, TH, n, "c25hcA" + n)))).toMatchObject({ t: "ack", seq: n });
    }
    expect(r.db.docVersions(TH).map((v) => v.upto)).toEqual([3, 2, 1]);
    expect(r.db.docVersion(TH, 1)).toMatchObject({ dseq: 1, ct: "c25hcA1", snap: true });
    expect(r.db.docVersion(TH, 2)).toMatchObject({ dseq: 2, ct: "c25hcA2", snap: true });
  });

  test("the pace is per member and per thread, and an hour later the same member may snapshot again", () => {
    const r = room();
    expect(only(r.sent(update("u1", TH), MEMBER))).toMatchObject({ t: "ack", seq: 1 });
    expect(only(r.sent(snap("s1", TH, 1), MEMBER))).toMatchObject({ t: "ack", seq: 1 });
    expect(only(r.sent(update("v1", TH2), MEMBER))).toMatchObject({ t: "ack", seq: 1 });
    expect(only(r.sent(snap("t1", TH2, 1), MEMBER))).toMatchObject({ t: "ack", seq: 1 });

    expect(only(r.sent(update("w1", TH), OTHER))).toMatchObject({ t: "ack", seq: 2 });
    expect(only(r.sent(snap("o1", TH, 2), OTHER))).toMatchObject({ t: "ack", seq: 2 });

    expect(only(r.sent(update("u2", TH), MEMBER))).toMatchObject({ t: "ack", seq: 3 });
    expect(only(r.sent(snap("s2", TH, 3), MEMBER))).toMatchObject({ t: "err", tag: "TooMany" });
    expect(only(r.sent(update("w2", TH), OTHER))).toMatchObject({ t: "ack", seq: 4 });
    expect(only(r.sent(snap("o2", TH, 4), OTHER))).toMatchObject({ t: "err", tag: "TooMany" });

    r.mem.query("UPDATE doc_early SET ts = ? WHERE th = ? AND pk = ?").run(Date.now() - DOC_VERSION_EVERY_MS - 1000, TH, MEMBER);
    expect(only(r.sent(update("u3", TH), MEMBER))).toMatchObject({ t: "ack", seq: 5 });
    expect(only(r.sent(snap("s3", TH, 5), MEMBER))).toMatchObject({ t: "ack", seq: 5 });
  });

  test("a snapshot that is due is never paced, whoever sends it", () => {
    const r = room();
    const big = "A".repeat(DOC_COMPACT_BYTES);
    for (const n of [1, 2, 3]) {
      expect(only(r.sent(update("u" + n, TH, big), MEMBER))).toMatchObject({ t: "ack", seq: n, compact: true });
      expect(only(r.sent(snap("s" + n, TH, n), MEMBER))).toMatchObject({ t: "ack", seq: n });
    }
    expect(r.db.docLog(TH)).toMatchObject({ head: 3, upto: 3, n: 0 });
  });

  test("the owner snapshots a small, idle log as often as it likes", () => {
    const r = room();
    for (const n of [1, 2, 3]) {
      expect(only(r.sent(update("u" + n, TH)))).toMatchObject({ t: "ack", seq: n });
      expect(only(r.sent(snap("s" + n, TH, n, "c25hcA" + n)))).toMatchObject({ t: "ack", seq: n });
    }
    expect(r.db.docVersions(TH).map((v) => v.upto)).toEqual([3, 2, 1]);
  });
});

describe("doc writes answer to the owner limits (T24299)", () => {
  test("a blocked owner: the channel refuses a doc update and a snapshot with the error a send gets, and stores nothing", () => {
    const r = leased(room({ personMessagesPerDay: 100 }));
    r.db.set("person_lease", JSON.stringify({ day: utcDay(Date.now()), granted: 0, over: false, blocked: true, limit: 100, asked: 0, decided: true }));
    const send = sendRefusal(r);
    expect(send.tag).toBe("Forbidden");

    expect(only(r.sent(update("u1", TH), MEMBER))).toMatchObject({ t: "err", id: "u1", th: TH, tag: "Forbidden", error: send.message });
    expect(only(r.sent(snap("s1", TH, 1), MEMBER))).toMatchObject({ t: "err", id: "s1", th: TH, tag: "Forbidden", error: send.message });
    expect(r.db.docLog(TH)).toMatchObject({ head: 0, upto: 0, n: 0, bytes: 0 });
    expect(r.db.docVersions(TH)).toEqual([]);
  });

  test("an owner over the day messages: doc writes are refused with the error a send gets", () => {
    const r = leased(room({ personMessagesPerDay: 1 }));
    r.db.set("person_lease", JSON.stringify({ day: utcDay(Date.now()), granted: 0, over: true, blocked: false, limit: 1, asked: 0, decided: true }));
    const send = sendRefusal(r);
    expect(send.tag).toBe("TooMany");

    expect(only(r.sent(update("u1", TH), MEMBER))).toMatchObject({ t: "err", id: "u1", th: TH, tag: "TooMany", error: send.message });
    expect(only(r.sent(snap("s1", TH, 1), MEMBER))).toMatchObject({ t: "err", id: "s1", th: TH, tag: "TooMany", error: send.message });
    expect(r.db.docLog(TH)).toMatchObject({ head: 0, upto: 0, n: 0 });
  });

  test("on a cold day doc.sub warms the owner lease, and once it comes back blocked doc writes are refused", () => {
    const r = leased(room({ personMessagesPerDay: 100 }));
    const sub = r.sent({ t: "doc.sub", th: TH, since: 0 }, MEMBER);
    expect(replies(sub).at(-1)).toMatchObject({ t: "doc.ready", th: TH, head: 0 });
    expect(sub.lease).toMatchObject({ user: "github_2", ask: { room: r.db.roomId, day: utcDay(Date.now()), free: 100 } });
    const day = sub.lease!.ask.day;

    runRoomSync(r.relay, r.db, leaseTake({ grant: 0, plan: "free", limit: 100, remaining: 0, blocked: true }, day));
    const send = sendRefusal(r);
    expect(only(r.sent(update("u1", TH), MEMBER))).toMatchObject({ t: "err", tag: "Forbidden", error: send.message });
    expect(r.db.docLog(TH)).toMatchObject({ head: 0, n: 0 });
  });

  test("on a cold day doc.sub hands back the lease ask, and a doc write or a snapshot is refused until the decision lands, ask and all", () => {
    const r = leased(room({ personMessagesPerDay: 100 }));
    const asked = { user: "github_2", ask: { room: r.db.roomId, day: utcDay(Date.now()) } };

    coldDay(r);
    const sub = r.sent({ t: "doc.sub", th: TH, since: 0 }, MEMBER);
    expect(replies(sub).at(-1)).toMatchObject({ t: "doc.ready", th: TH, head: 0 });
    expect(sub.lease).toMatchObject(asked);

    coldDay(r);
    const wrote = r.sent(update("u1", TH), MEMBER);
    expect(only(wrote)).toMatchObject({ t: "err", id: "u1", th: TH, tag: "TooMany", error: expect.stringContaining("allowance") });
    expect(wrote.lease).toMatchObject(asked);

    coldDay(r);
    const stale = r.sent({ t: "doc", id: "u2", th: TH, iv: IV, ct: "eA", e: 7 }, MEMBER);
    expect(only(stale)).toMatchObject({ t: "err", tag: "Conflict" });
    expect(stale.lease).toMatchObject(asked);

    coldDay(r);
    const snapped = r.sent(snap("s1", TH, 1), MEMBER);
    expect(only(snapped)).toMatchObject({ t: "err", id: "s1", th: TH, tag: "TooMany" });
    expect(snapped.lease).toMatchObject(asked);

    coldDay(r);
    const far = r.sent({ t: "doc.snap", id: "s2", th: TH, upto: 99, iv: IV, ct: "eA", e: 7 }, MEMBER);
    expect(only(far)).toMatchObject({ t: "err", tag: "Conflict" });
    expect(far.lease).toMatchObject(asked);
  });

  test("a doc write while the first owner-lease decision is outstanding stores nothing, and a later grant lets it through", () => {
    const r = leased(room({ personMessagesPerDay: 100 }));

    const pending = only(r.sent(update("u1", TH), MEMBER));
    expect(pending).toMatchObject({ t: "err", id: "u1", th: TH, tag: "TooMany" });
    expect(pending).toHaveProperty("retryAfter", 2);
    expect(only(r.sent(snap("s1", TH, 1), MEMBER))).toMatchObject({ t: "err", id: "s1", th: TH, tag: "TooMany" });
    expect(r.db.docLog(TH)).toMatchObject({ head: 0, upto: 0, n: 0, bytes: 0 });
    expect(r.db.docVersions(TH)).toEqual([]);

    runRoomSync(r.relay, r.db, leaseTake({ grant: LEASE_BATCH, plan: "free", limit: 100, remaining: 100, blocked: false }, utcDay(Date.now())));
    expect(only(r.sent(update("u1", TH), MEMBER))).toMatchObject({ t: "ack", seq: 1 });
    expect(only(r.sent(snap("s1", TH, 1), MEMBER))).toMatchObject({ t: "ack", seq: 1 });
    expect(r.db.docLog(TH)).toMatchObject({ head: 1, upto: 1, n: 0 });
  });
});
