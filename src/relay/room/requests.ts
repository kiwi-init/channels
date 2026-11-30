import * as Effect from "effect/Effect";
import { delegateStatement } from "@kiwi/core/delegation.ts";
import { verify, verifyText } from "@kiwi/core/identity.ts";
import { INVITE_NONCE_RE, inviteStatement, isInviteRefusal } from "@kiwi/core/invite.ts";
import { JOIN_BOX_MAX } from "@kiwi/core/membership.ts";
import { commitTo, NONCE_RE, ownerNonceStatement } from "@kiwi/core/sas.ts";
import { BadRequest, Conflict, Denied, NotFound, Removed, TooLarge, TooMany, UpdateRequired } from "../failures.ts";
import { fits, JoinRequest } from "../schema.ts";
import { readMeta, UPDATE_KIWI } from "./auth.ts";
import { RoomStore, type Sql } from "./db.ts";
import { MAX_PENDING, REQUEST_TTL_MS, REQUEST_WAIT_MAX_S } from "./limits.ts";
import { liveDelegation } from "./delegations.ts";
import { keysFor } from "./members.ts";

export const request = Effect.fn("Room.request")(function* (body: RequestBody) {
  const db = yield* RoomStore;
  yield* readMeta;
  db.migrate();
  const { pk, xpk, box, ts, sig, commit } = body ?? ({} as RequestBody);
  if (typeof commit !== "string") return yield* new UpdateRequired({ message: UPDATE_KIWI });
  if (!fits(JoinRequest, body)) return yield* new BadRequest({ message: "bad request" });
  if (box.length > JOIN_BOX_MAX) return yield* new TooLarge({ message: "request too large" });
  if (!(yield* Effect.promise(() => verify({ room: db.roomId, pk, xpk, box, ts, commit, sig })))) return yield* new BadRequest({ message: "bad request signature" });
  if (Math.abs(Date.now() - ts) > REQUEST_TTL_MS) return yield* new BadRequest({ message: "request timestamp out of range" });
  const toDelegate = yield* delegateBox(db.roomId, body);
  const invite = yield* inviteOf(db.roomId, body);
  if (db.isMember(pk)) return yield* new Conflict({ message: "already a member" });
  db.sql.run("DELETE FROM requests WHERE COALESCE(received, ts) < ?", Date.now() - REQUEST_TTL_MS);
  const existing = db.sql.all<{ id: string; status: string; invite: string | null }>("SELECT id, status, invite FROM requests WHERE pk = ?", pk)[0];
  if (existing?.status === "denied") return yield* new Denied({ message: "this key was denied" });
  if (db.sql.all("SELECT 1 FROM members WHERE pk = ? AND active = 0", pk).length) return yield* new Removed({ message: "this key was removed; join with a new identity" });
  const spent = invite !== null && (db.inviteSpentBy(invite) ?? pk) !== pk;
  const status = spent ? "refused" : "pending";
  const reason = spent ? "used" : null;
  if (existing && (existing.status === "refused" || existing.invite !== invite)) {
    db.sql.run(
      "UPDATE requests SET box = ?, sig = ?, ts = ?, invite = ?, status = ?, reason = ?, dpk = ?, dbox = ?, dsig = ? WHERE id = ? AND status IN ('pending', 'refused')",
      box,
      sig,
      ts,
      invite,
      status,
      reason,
      toDelegate?.dpk ?? null,
      toDelegate?.dbox ?? null,
      toDelegate?.dsig ?? null,
      existing.id,
    );
  }
  if (existing) {
    db.sql.run(
      "UPDATE requests SET commit_to = ?, box = ?, sig = ?, ts = ?, owner_nonce = NULL, reveal = NULL, dpk = ?, dbox = ?, dsig = ? WHERE id = ? AND status = 'pending' AND commit_to IS NOT ?",
      commit,
      box,
      sig,
      ts,
      toDelegate?.dpk ?? null,
      toDelegate?.dbox ?? null,
      toDelegate?.dsig ?? null,
      existing.id,
      commit,
    );
    return { id: existing.id, fresh: false };
  }
  const pending = db.sql.all<{ n: number }>("SELECT COUNT(*) AS n FROM requests WHERE status = 'pending'")[0]!.n;
  if (pending >= MAX_PENDING) return yield* new TooMany({ message: "too many pending join requests" });
  const id = crypto.randomUUID();
  db.sql.run(
    "INSERT INTO requests (id, pk, xpk, box, sig, ts, status, reason, invite, kind, received, commit_to, dpk, dbox, dsig) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'agent', ?, ?, ?, ?, ?)",
    id,
    pk,
    xpk,
    box,
    sig,
    ts,
    status,
    reason,
    invite,
    Date.now(),
    commit,
    toDelegate?.dpk ?? null,
    toDelegate?.dbox ?? null,
    toDelegate?.dsig ?? null,
  );
  return { id, fresh: true };
});

const KEY_RE = /^[A-Za-z0-9_-]{43}$/;
const SIG_RE = /^[A-Za-z0-9_-]{86}$/;

const delegateBox = Effect.fn("Room.delegateBox")(function* (room: string, body: RequestBody) {
  const { pk, dpk, dbox, dsig } = body;
  if (dpk === undefined && dbox === undefined && dsig === undefined) return null;
  if (typeof dpk !== "string" || !KEY_RE.test(dpk) || typeof dbox !== "string" || typeof dsig !== "string" || !SIG_RE.test(dsig)) return yield* new BadRequest({ message: "bad request" });
  if (dbox.length > JOIN_BOX_MAX) return yield* new TooLarge({ message: "request too large" });
  if (!(yield* Effect.promise(() => verifyText(pk, dsig, delegateStatement(room, pk, dpk, dbox))))) return yield* new BadRequest({ message: "bad request signature" });
  return { dpk, dbox, dsig };
});

const inviteOf = Effect.fn("Room.inviteOf")(function* (room: string, body: RequestBody) {
  const { pk, invite, isig } = body;
  if (invite === undefined && isig === undefined) return null;
  if (typeof invite !== "string" || !INVITE_NONCE_RE.test(invite) || typeof isig !== "string" || !SIG_RE.test(isig)) return yield* new BadRequest({ message: "bad request" });
  if (!(yield* Effect.promise(() => verifyText(pk, isig, inviteStatement(room, pk, invite))))) return yield* new BadRequest({ message: "bad request signature" });
  return invite;
});

export const refuse = Effect.fn("Room.refuse")(function* (id: string, reason: unknown, version: unknown, delegate?: string) {
  const db = yield* RoomStore;
  db.migrate();
  if (!isInviteRefusal(reason)) return yield* new BadRequest({ message: "reason: why the invite is refused" });
  if (typeof version !== "string") return yield* new BadRequest({ message: "version: the request's signature, as it was checked" });
  const outcome = db.atomically(() => {
    const r = db.sql.all<{ dpk: string | null; sig: string }>("SELECT dpk, sig FROM requests WHERE id = ? AND status = 'pending'", id)[0];
    if (!r || (delegate && r.dpk !== delegate)) return "missing";
    if (r.sig !== version) return "stale";
    db.sql.run("UPDATE requests SET status = 'refused', reason = ?, received = ? WHERE id = ?", reason, Date.now(), id);
    return "refused";
  });
  if (outcome === "missing") return yield* new NotFound({ message: "no such pending request" });
  if (outcome === "stale") return yield* new Conflict({ message: "this request changed or was settled since it was opened; open it again" });
});

export const requestStatus = Effect.fn("Room.requestStatus")(function* (id: string, pk: string) {
  const db = yield* RoomStore;
  yield* readMeta;
  db.migrate();
  const r = db.sql.all<{ pk: string; status: string; owner_nonce: string | null; reveal: string | null; dpk: string | null; reason: string | null }>(
    "SELECT pk, status, owner_nonce, reveal, dpk, reason FROM requests WHERE id = ?",
    id,
  )[0];
  if (!r || r.pk !== pk) return yield* new NotFound({ message: "no such request" });
  if (r.status === "refused") return { status: r.status, reason: isInviteRefusal(r.reason) ? r.reason : "invalid" } satisfies RequestStatus;
  if (r.status === "pending") {
    const delegation = r.owner_nonce && r.dpk ? (yield* liveDelegation(r.dpk))?.d : undefined;
    return { status: r.status, ownerNonce: r.owner_nonce, revealed: !!r.reveal, ...(delegation ? { delegation } : {}) } satisfies RequestStatus;
  }
  if (r.status !== "approved" || !db.isMember(pk)) return { status: r.status } satisfies RequestStatus;
  return { status: "approved", ...(yield* keysFor(pk)) } satisfies RequestStatus;
});

type RequestStatus = { status: string; reason?: string; ownerNonce?: string | null; revealed?: boolean; epoch?: number; keys?: Record<string, string>; delegation?: string };

export const requestTag = (status: RequestStatus): string => {
  let h = 0x811c9dc5;
  for (const c of JSON.stringify(status)) h = Math.imul(h ^ c.charCodeAt(0), 0x01000193);
  return `"request-${(h >>> 0).toString(36)}"`;
};

export const requestWait = (url: URL): number => {
  const wait = Number(url.searchParams.get("wait") ?? 0);
  return Number.isFinite(wait) && wait > 0 ? Math.min(wait, REQUEST_WAIT_MAX_S) * 1000 : 0;
};

type Watch = { rev: number; gone: boolean; wakes: Set<() => void> };

const watches = new WeakMap<Sql, Watch>();

const wakeAll = (w: Watch) => {
  const wakes = [...w.wakes];
  w.wakes.clear();
  for (const wake of wakes) wake();
};

export const requestsChanged = (sql: Sql): void => {
  const w = watches.get(sql);
  if (!w) return;
  w.rev++;
  wakeAll(w);
};

export const requestsGone = (sql: Sql): void => {
  const w = watches.get(sql);
  if (!w) return;
  watches.delete(sql);
  w.gone = true;
  wakeAll(w);
};

export const watchRequests = (sql: Sql) => {
  const w = watches.get(sql) ?? { rev: 0, gone: false, wakes: new Set<() => void>() };
  watches.set(sql, w);
  return {
    rev: () => w.rev,
    gone: () => w.gone,
    next: (seen: number, ms: number, signal: AbortSignal) =>
      new Promise<void>((resolve) => {
        if (seen !== w.rev || w.gone || signal.aborted) return resolve();
        const done = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", done);
          w.wakes.delete(done);
          resolve();
        };
        const timer = setTimeout(done, ms);
        signal.addEventListener("abort", done);
        w.wakes.add(done);
      }),
  };
};

const pendingCheck = Effect.fn("Room.pendingCheck")(function* (id: string) {
  const db = yield* RoomStore;
  db.migrate();
  const r = db.sql.all<{ pk: string; commit: string | null; ownerNonce: string | null; reveal: string | null; dpk: string | null }>(
    "SELECT pk, commit_to AS \"commit\", owner_nonce AS ownerNonce, reveal, dpk FROM requests WHERE id = ? AND status = 'pending'",
    id,
  )[0];
  if (!r?.commit) return yield* new NotFound({ message: "no such pending request" });
  return r as { pk: string; commit: string; ownerNonce: string | null; reveal: string | null; dpk: string | null };
});

export const setOwnerNonce = Effect.fn("Room.setOwnerNonce")(function* (id: string, nonce: unknown, delegate?: string) {
  const db = yield* RoomStore;
  const r = yield* pendingCheck(id);
  if (delegate && r.dpk !== delegate) return yield* new NotFound({ message: "no such pending request" });
  const signer = delegate ?? (yield* readMeta).ownerPk;
  if (typeof nonce !== "string" || !(yield* Effect.promise(() => verifyText(signer, nonce, ownerNonceStatement(db.roomId, r.pk, r.commit))))) {
    return yield* new BadRequest({ message: "that isn't the owner's signature over this request" });
  }
  if (r.ownerNonce && r.ownerNonce !== nonce) return yield* new Conflict({ message: "this request already has the owner's nonce" });
  db.sql.run("UPDATE requests SET owner_nonce = ? WHERE id = ?", nonce, id);
});

export const reveal = Effect.fn("Room.reveal")(function* (id: string, pk: string, nonce: unknown) {
  const db = yield* RoomStore;
  const r = yield* pendingCheck(id);
  if (r.pk !== pk) return yield* new NotFound({ message: "no such pending request" });
  if (!r.ownerNonce) return yield* new Conflict({ message: "wait for the owner's half of the check" });
  if (typeof nonce !== "string" || !NONCE_RE.test(nonce) || (yield* Effect.promise(() => commitTo(db.roomId, pk, nonce))) !== r.commit) {
    return yield* new BadRequest({ message: "that nonce doesn't match the request" });
  }
  if (r.reveal === nonce) return false;
  db.sql.run("UPDATE requests SET reveal = ? WHERE id = ?", nonce, id);
  return true;
});

export const requireChecked = Effect.fn("Room.requireChecked")(function* (request: string | undefined, pk: string, delegate?: string) {
  const db = yield* RoomStore;
  db.migrate();
  const r = request ? db.sql.all<{ pk: string; reveal: string | null; dpk: string | null }>("SELECT pk, reveal, dpk FROM requests WHERE id = ? AND status = 'pending'", request)[0] : undefined;
  if (!r || r.pk !== pk || (delegate && r.dpk !== delegate)) return yield* new BadRequest({ message: "approve a pending request" });
  if (!r.reveal) return yield* new Conflict({ message: "this request hasn't finished its code check yet" });
});

export interface RequestBody {
  id?: string;
  pk: string;
  xpk: string;
  box: string;
  ts: number;
  commit: string;
  sig: string;
  dpk?: string;
  dbox?: string;
  dsig?: string;
  invite?: string;
  isig?: string;
}
