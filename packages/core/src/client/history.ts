import { whole } from "../whole-text.ts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { open } from "../crypto.ts";

const rooms = () => import("../private-room.ts");
import { verify } from "../identity.ts";
import { fileAttachment, isEvent, PAGE_LIMIT, rasterAttachment, wellFormed, type Envelope, type Message, type WirePayload } from "../protocol.ts";
import type { FoldBase } from "../state.ts";
import type { ChannelCore } from "./core.ts";
import { RelayError, type MemberRefusal } from "./errors.ts";
import { listIn, notTheRelay, type Relay } from "./relay.ts";

interface PageOffer {
  cap: string;
  next: number;
}

export function received(sent: WirePayload, seq: number, rts: number | undefined, sigOk: boolean, rocc?: string): Message {
  const p = whole(sent);
  const { ev, rts: claimedRts, rocc: claimedRocc, ...rest } = p as WirePayload & { rts?: unknown; rocc?: unknown };
  void [claimedRts, claimedRocc];
  const imgs = Array.isArray(p.imgs) ? p.imgs.filter(rasterAttachment) : undefined;
  const files = Array.isArray(p.files) ? p.files.filter(fileAttachment) : undefined;
  return {
    ...rest,
    ...(ev === undefined ? {} : isEvent(ev) ? { ev } : { newer: ev }),
    ...(imgs?.length ? { imgs } : { imgs: undefined }),
    ...(files?.length ? { files } : { files: undefined }),
    seq,
    ...(rts !== undefined ? { rts } : {}),
    ...(rocc !== undefined ? { rocc } : {}),
    sigOk,
  };
}

export interface HistoryFx {
  head(): Effect.Effect<number, MemberRefusal, Relay>;
  markRead(seq: number): Effect.Effect<void, never, Relay>;
  getNote(id: string): Effect.Effect<{ box: string; version: number } | null, MemberRefusal, Relay>;
  putNote(id: string, box: string, prev: number | null): Effect.Effect<{ conflict: false; version: number } | { conflict: true; box: string | null; version: number | null }, MemberRefusal, Relay>;
  decrypt(env: Envelope): Effect.Effect<Message | null, never, Relay>;
  decryptToShow(env: Envelope): Effect.Effect<Message | null, never, Relay>;
  unseal(m: Message): Effect.Effect<Message | null>;
  settle(m: Message): Effect.Effect<Message>;
  openRooms(base: FoldBase): Effect.Effect<FoldBase>;
  history(since: number): Effect.Effect<{ head: number; messages: Message[]; first: number | null; through: number; whole: boolean }, MemberRefusal, Relay>;
  page(since: number, limit: number): Effect.Effect<Message[], MemberRefusal, Relay>;
  envelopes(since: number, limit: number): Effect.Effect<{ head: number; messages: Envelope[] }, MemberRefusal, Relay>;
}

export class ChannelHistory {
  private markedTo = 0;
  private marksUnknown = false;

  constructor(private readonly ch: ChannelCore) {}

  readonly fx: HistoryFx = {
    head: Effect.fn("Channel.head")({ self: this }, function* (this: ChannelHistory) {
      const { head } = yield* this.ch.request<{ head?: unknown }>("/");
      if (typeof head !== "number" || !Number.isSafeInteger(head) || head < 0) return yield* notTheRelay(this.ch.relay);
      return head;
    }),

    markRead: Effect.fn("Channel.markRead")({ self: this }, function* (this: ChannelHistory, seq: number) {
      if (this.marksUnknown || !Number.isSafeInteger(seq) || seq <= this.markedTo) return;
      const exit = yield* Effect.exit(this.ch.request("/read", { method: "POST", body: JSON.stringify({ seq }) }));
      if (Exit.isSuccess(exit)) this.markedTo = seq;
      else if (/not found/i.test(String((Cause.squash(exit.cause) as Error)?.message ?? ""))) this.marksUnknown = true;
    }),

    getNote: Effect.fn("Channel.getNote")({ self: this }, function* (this: ChannelHistory, id: string) {
      return yield* this.ch.request<{ box: string; version: number }>(`/note/${id}`).pipe(
        Effect.catchIf(
          (err) => err instanceof RelayError && err.status === 404,
          () => Effect.succeed(null),
        ),
      );
    }),

    putNote: Effect.fn("Channel.putNote")({ self: this }, function* (this: ChannelHistory, id: string, box: string, prev: number | null) {
      return yield* this.ch.request<{ conflict: false; version: number } | { conflict: true; box: string | null; version: number | null }>(`/note/${id}`, {
        method: "PUT",
        body: JSON.stringify({ box, prev }),
      });
    }),

    decrypt: Effect.fn("Channel.decrypt")({ self: this }, function* (this: ChannelHistory, env: Envelope) {
      const sent = yield* this.received(env, () => this.waitForKey(env));
      const m = sent && (yield* this.ch.fx.unseal(sent));
      if (m || this.ch.letters?.has(env.seq) || this.ch.unopened.has(env.seq)) this.ch.skipped.delete(env.seq);
      else if (Number.isSafeInteger(env.seq)) this.ch.skipped.add(env.seq);
      return m;
    }),

    decryptToShow: Effect.fn("Channel.decryptToShow")({ self: this }, function* (this: ChannelHistory, env: Envelope) {
      const m = yield* this.received(env);
      return m && (yield* this.openLetter(m));
    }),

    openRooms: Effect.fn("Channel.openRooms")({ self: this }, function* (this: ChannelHistory, base: FoldBase) {
      this.ch.learnBase(base.rooms);
      if (!this.ch.opensRooms || !base.secret?.length) return base;
      return yield* Effect.promise(async () => (await rooms()).openBaseRooms(this.ch, base));
    }),

    settle: Effect.fn("Channel.settle")({ self: this }, function* (this: ChannelHistory, m: Message) {
      this.ch.learnRoom(m);
      if (m.ev?.op !== "room.seal" || !this.ch.opensRooms) return m;
      return yield* Effect.promise(async () => (await rooms()).settleSeal(this.ch, m));
    }),

    unseal: Effect.fn("Channel.unseal")({ self: this }, function* (this: ChannelHistory, m: Message) {
      if (m.ev?.op === "room.msg") this.ch.letters?.set(m.seq, m);
      return yield* this.openLetter(m);
    }),

    history: Effect.fn("Channel.history")({ self: this }, function* (this: ChannelHistory, since: number) {
      const messages: Message[] = [];
      let head = since;
      let through = since;
      let read = 0;
      const take = (envelopes: Envelope[]) =>
        Effect.gen({ self: this }, function* () {
          const known = this.ch.roomKeys.size;
          const decrypted = yield* Effect.forEach(envelopes, (e) => this.ch.fx.decrypt(e), { concurrency: "unbounded" });
          for (let i = 0; i < decrypted.length; i++) {
            const m = decrypted[i];
            if (m?.ev?.op === "room.seal" || m?.ev?.op === "room.create" || m?.ev?.op === "room.members" || m?.ev?.op === "room.leave") decrypted[i] = yield* this.ch.fx.settle(m);
          }
          if (this.ch.roomKeys.size > known) for (let i = 0; i < envelopes.length; i++) if (!decrypted[i]) decrypted[i] = yield* this.ch.fx.decrypt(envelopes[i]!);
          for (let i = 0; i < envelopes.length; i++) {
            const at = envelopes[i]!.seq;
            if (!Number.isSafeInteger(at) || at <= since) continue;
            const m = decrypted[i];
            if (m) messages.push(m);
            if (m || this.ch.hidden.has(at) || this.ch.malformed.has(at)) read++;
            since = at;
            if (since === through + 1) through = since;
          }
        });
      let ask: Record<string, number> = { pages: 1 };
      let first: number | null = null;
      for (;;) {
        const from = since;
        const page = yield* this.ch.request<{ head: number; messages: Envelope[]; pages?: PageOffer }>("/messages", {}, { since, ...ask });
        const got = yield* listIn(page.messages, "GET /messages");
        ask = {};
        head = page.head;
        first ??= got[0]?.seq ?? null;
        yield* take(got);
        const offer = page.pages;
        if (offer && typeof offer.cap === "string" && Number.isSafeInteger(offer.next) && offer.next % PAGE_LIMIT === 0 && offer.next >= since && offer.next < head) {
          since = offer.next;
          for (let k = offer.next / PAGE_LIMIT; (k + 1) * PAGE_LIMIT <= head; k++) {
            const exit = yield* Effect.exit(Effect.flatMap(this.ch.request<{ messages: Envelope[] }>(`/pages/${k}`, {}, { cap: offer.cap }), (p) => listIn(p.messages, "GET /pages")));
            if (Exit.isFailure(exit)) break;
            yield* take(exit.value.filter((e) => e.seq > k * PAGE_LIMIT && e.seq <= (k + 1) * PAGE_LIMIT));
            since = (k + 1) * PAGE_LIMIT;
          }
          if (since >= head) break;
          continue;
        }
        if (since <= from || since >= head) break;
      }
      return { head, messages, first, through, whole: first === 1 && through === head && read === head };
    }),

    envelopes: Effect.fn("Channel.envelopes")({ self: this }, function* (this: ChannelHistory, since: number, limit: number) {
      const page = yield* this.ch.request<{ head: number; messages: Envelope[] }>("/messages", {}, { since, limit });
      return { ...page, messages: yield* listIn(page.messages, "GET /messages") };
    }),

    page: Effect.fn("Channel.page")({ self: this }, function* (this: ChannelHistory, since: number, limit: number) {
      const page = yield* this.ch.request<{ head: number; messages: Envelope[] }>("/messages", {}, { since, limit });
      const asked = (yield* listIn(page.messages, "GET /messages")).filter((e) => e.seq > since && e.seq <= since + limit);
      const decrypted = yield* Effect.forEach(asked, (e) => this.ch.fx.decryptToShow(e), { concurrency: "unbounded" });
      return decrypted.filter((m): m is Message => !!m);
    }),
  };

  private readonly received = Effect.fn("Channel.received")({ self: this }, function* (this: ChannelHistory, env: Envelope, noKey?: () => void) {
    if (!Number.isSafeInteger(env.seq) || env.seq < 1 || !Number.isFinite(env.ts)) return null;
    const key = yield* this.keyFor(env.e ?? 0);
    if (!key) {
      noKey?.();
      return null;
    }
    const p = (yield* Effect.promise(() => open(key, this.ch.roomId, env.iv, env.ct).catch(() => null))) as unknown;
    if (!wellFormed(p)) {
      if (p !== null) this.ch.malformed.add(env.seq);
      return null;
    }
    return received(p, env.seq, env.ts, yield* Effect.promise(() => verify(p)), typeof env.occ === "string" ? env.occ : undefined);
  });

  private readonly openLetter = Effect.fn("Channel.openLetter")({ self: this }, function* (this: ChannelHistory, m: Message) {
    const ev = m.ev;
    if (ev?.op !== "room.msg") return m;
    const key = this.ch.opensRooms ? this.ch.roomKeys.get(`${ev.room}/${ev.n}`) : undefined;
    if (!key) {
      this.ch.hidden.add(m.seq);
      return null;
    }
    const inner = yield* Effect.promise(async () => (await rooms()).openLetter(this.ch.roomId, ev, key));
    if (!wellFormed(inner)) {
      this.ch.malformed.add(m.seq);
      return null;
    }
    if (whole({ from: inner.from }).from !== m.from) {
      this.ch.malformed.add(m.seq);
      return null;
    }
    const opened = received(inner, m.seq, m.rts ?? m.ts, yield* Effect.promise(() => verify(inner)), m.rocc);
    if (opened.pk !== m.pk) {
      this.ch.malformed.add(m.seq);
      return null;
    }
    return { ...opened, room: ev.room, sealed: { room: ev.room, n: ev.n } };
  });

  private waitForKey(env: Envelope): void {
    const e = env.e ?? 0;
    this.ch.keyless.add(env.seq);
    if (Number.isSafeInteger(e) && (e > this.ch.access.epoch || this.ch.access.keys[String(e)])) this.ch.unopened.set(env.seq, e);
  }

  keyFor(e: number): Effect.Effect<string | undefined, never, Relay> {
    return Effect.gen({ self: this }, function* () {
      if (!this.ch.access.keys[String(e)]) yield* Effect.ignoreCause(this.ch.fx.refreshKeys());
      return this.ch.access.keys[String(e)];
    });
  }
}
