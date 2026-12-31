import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import type * as Scoped from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import { Channel, eachLive, QUIET_DROP_MS, reason, type ChannelGone, type Live, type Refused } from "@kiwi/core/client.ts";
import { Cursor, Keystore } from "../config.ts";
import { daemonPresence, daemonSeat } from "../daemon/rpc.ts";
import { isReach } from "@kiwi/core/activity.ts";
import { PROTOCOL_VERSION, type Message, type Presence } from "@kiwi/core/protocol.ts";
import { addMarks, type Marks } from "@kiwi/core/receipts.ts";
import { Rejected } from "@kiwi/core/refusals.ts";
import { TOO_MANY_REQUESTS } from "@kiwi/core/sas.ts";
import type { ChannelState } from "@kiwi/core/state.ts";
import { isWakeVia, viaOf } from "@kiwi/core/wake.ts";
import { asKept, holding, isAnswer, MARK_EVERY_MS, orNone, type Agent, type Delivery, type Hearing } from "./shared.ts";
import { SessionState } from "./state.ts";
import { narrows } from "./wants.ts";

const BEACON_SLACK_MS = 5_000;

function kept(p: Presence & { sigOk: boolean }): Presence {
  const { readAt, wake, ...rest } = p;
  return {
    ...rest,
    ...(typeof readAt === "number" && Number.isFinite(readAt) ? { readAt } : {}),
    ...(isWakeVia(wake) ? { wake } : {}),
  };
}

export class SessionListen extends SessionState {
  listen<R = never>(onMessage: (m: Message, state: ChannelState) => Effect.Effect<void | boolean, unknown, R>, opts: Delivery & Hearing<R>): Effect.Effect<void, Refused | ChannelGone, Agent | R> {
    return Effect.gen({ self: this }, function* () {
      yield* this.unheld;
      if (opts.hold !== false) yield* holding(this.alias, this.me, opts.marks !== false);
      const status = (line: string) => opts.onStatus?.(line) ?? Effect.void;
      const reached = yield* this.reach(status);
      const since = reached.since;
      let { messages, state } = reached;
      const cursor = yield* Cursor;
      const seen = yield* cursor.seen(this.alias, this.me);
      const aside = <E, R2>(e: Effect.Effect<unknown, E, R2>) => Effect.forkScoped(Effect.ignoreCause(e));

      if (opts.onNothingUnread && !messages.some((m) => m.seq > since && !seen.has(m.seq) && this.wants(m, state, opts))) yield* opts.onNothingUnread;

      let readTo = 0;
      let saidTo = 0;
      let held = false;
      const waiting = new Set([...this.ch.unopened.keys()].filter((seq) => seq > since));
      const narrowed = narrows(opts);
      let mark: ((seq: number) => boolean) | null = null;
      const away = yield* Deferred.make<void, Rejected>();
      const lost = Effect.flatMap(Effect.exit(this.unheld), (exit) => (Exit.isSuccess(exit) ? Effect.succeed(false) : Effect.as(Deferred.failCause(away, exit.cause), true)));
      const stillOurs = <A, E, R2>(e: Effect.Effect<A, E, R2>) => Effect.flatMap(lost, (gone) => (gone ? Effect.void : Effect.asVoid(e)));
      const hear = (m: Message) =>
        Effect.gen({ self: this }, function* () {
          yield* reopen;
          if (m.seq > (messages.at(-1)?.seq ?? 0)) {
            messages = [...messages, m];
            yield* this.keepHeard(m);
            state = yield* this.foldState(messages, yield* this.members());
            if (state.trust.get(m.seq) === "forged") state = yield* this.foldState(messages, yield* this.members(true));
          }
          yield* deliver(m);
        });
      const deliver = (m: Message) =>
        Effect.gen({ self: this }, function* () {
          const fresh = !seen.has(m.seq);
          const wanted = fresh && this.wants(m, state, opts);
          if (wanted && (yield* lost)) return;
          const delivered = wanted && (yield* onMessage(asKept(m, state), state)) !== false;
          if (delivered) {
            readTo = Math.max(readTo, m.seq);
            seen.add(m.seq);
          }
          if (fresh && !delivered && (wanted || (narrowed && this.wants(m, state)))) held = true;
          if (yield* lost) return;
          if (!held && !waiting.size) yield* cursor.write(this.alias, this.me, m.seq);
          else if (delivered) yield* cursor.markSeen(this.alias, this.me, [m.seq]);
        });

      const reopen: Effect.Effect<void, unknown, Agent | R> = Effect.gen({ self: this }, function* () {
        if (!waiting.size) return;
        this.owe(Math.max(...waiting));
        const now = yield* orNone(this.state());
        if (!now) return;
        ({ messages, state } = now);
        for (const seq of [...waiting].sort((a, b) => a - b)) {
          if (this.ch.unopened.has(seq)) continue;
          const m = messages.find((x) => x.seq === seq);
          waiting.delete(seq);
          if (m) yield* deliver(m);
          if (yield* lost) return;
        }
      });

      const oneAtATime = yield* Semaphore.make(1);
      yield* aside(Effect.forever(Effect.andThen(Effect.sleep(this.retryMs), Effect.ignoreCause(stillOurs(oneAtATime.withPermit(reopen))))));

      const sayRead = Effect.sync(() => {
        if (readTo > saidTo && mark?.(readTo)) saidTo = readTo;
      });
      if (opts.marks !== false) {
        yield* Effect.forkScoped(Effect.forever(Effect.andThen(Effect.sleep(MARK_EVERY_MS), sayRead)));
        yield* Effect.addFinalizer(() => Effect.suspend(() => (readTo > saidTo ? this.markRead(readTo) : Effect.void)));
      }

      const opened = ({ mark: on, kind }: Extract<Live, { _tag: "Open" }>) =>
        Effect.gen({ self: this }, function* () {
          mark = on;
          if (kind === "page") return;
          yield* aside(this.members(true));
        });

      const handle = (ev: Live): Effect.Effect<void, unknown, Agent | R | Scoped.Scope> => {
        switch (ev._tag) {
          case "Open":
            return opened(ev);
          case "Message":
            return stillOurs(oneAtATime.withPermit(hear(ev.message)));
          case "Unread":
            if (!this.ch.unopened.has(ev.envelope.seq)) return Effect.void;
            waiting.add(ev.envelope.seq);
            return oneAtATime.withPermit(Effect.asVoid(this.saveHeard(ev.envelope.seq)));
          case "Roster":
            this.postingChecked = false;
            return aside(Effect.andThen(this.members(true), this.chores()));
          case "Request":
            return opts.onNotice ? stillOurs(aside(this.notices(opts.onNotice))) : Effect.void;
          default:
            return Effect.void;
        }
      };
      if (opts.onNotice) yield* aside(this.notices(opts.onNotice));
      yield* Effect.raceFirst(eachLive(this.ch.fx.live(since, { presence: false, reads: false }), handle, status), Deferred.await(away));
    }).pipe(Effect.scoped);
  }

  private ownerChannel() {
    return Effect.gen({ self: this }, function* (this: SessionListen) {
      if (this.identity.pk === this.cfg.ownerPk) return this.ch;
      const name = this.cfg.owner;
      if (!name) return null;
      const keys = yield* Keystore;
      if (!(yield* keys.identitiesIn(this.cfg.roomId)).includes(name)) return null;
      const identity = yield* keys.identity(name, this.cfg.roomId);
      return new Channel(this.cfg, this.cfg.relay, identity);
    });
  }

  notices<R>(notice: (text: string) => Effect.Effect<void, never, R>) {
    return Effect.gen({ self: this }, function* (this: SessionListen) {
      const owner = yield* this.ownerChannel();
      if (!owner) return;
      const budget = (yield* Keystore).budget;
      for (const r of yield* owner.fx.requests({ budget })) {
        if (r.check === "ready") {
          yield* notice(`join request: "${r.name}" wants in, verification code ${r.code}. ` + `Only your human may approve, in the Channels app, after checking the code matches.`);
        } else if (r.check === "unchecked") {
          yield* notice(`join request: "${r.name}" wants in, but this computer has checked its share of join requests today. ${TOO_MANY_REQUESTS}`);
        }
      }
    });
  }

  private reach(status: (line: string) => Effect.Effect<void>) {
    return Effect.gen({ self: this }, function* () {
      const start = Effect.gen({ self: this }, function* () {
        yield* this.chores();
        const since = yield* this.cursor();
        return { since, ...(yield* this.state()) };
      });
      const downSince = Date.now();
      let told = false;
      for (let backoff = 500; ; backoff = Math.min(backoff * 2, 30_000)) {
        const exit = yield* Effect.exit(start);
        if (Exit.isSuccess(exit)) {
          if (told) yield* status(`reached the relay after ${Math.round((Date.now() - downSince) / 1000)}s`);
          return exit.value;
        }
        const err = Cause.squash(exit.cause);
        if (isAnswer(err)) return yield* Effect.failCause(exit.cause);
        if (!told && Date.now() - downSince >= QUIET_DROP_MS) {
          told = true;
          yield* status(`can't reach the relay (${reason(err)}); still retrying`);
        }
        yield* Effect.sleep(backoff);
      }
    });
  }

  private signed(roster: readonly { name: string; pk: string; active: boolean }[]) {
    return (p: Presence & { sigOk: boolean }) => p.client !== "probe" && p.from !== this.me && p.sigOk && roster.find((r) => r.name === p.from && r.active)?.pk === p.pk;
  }

  readonly heard = Effect.fn("AgentSession.heard")({ self: this }, function* (this: SessionListen) {
    const [cached, roster] = yield* Effect.all([Effect.promise(() => daemonPresence(this.alias, this.me)), this.members()], { concurrency: "unbounded" });
    const now = Date.now();
    if (!cached || now - cached.since < cached.beaconMs + BEACON_SLACK_MS) return null;
    const signed = this.signed(roster);
    const found = new Map<string, Presence>();
    for (const { presence, at } of cached.presence) if (signed(presence) && now - at <= 2 * cached.beaconMs + BEACON_SLACK_MS) found.set(presence.from, kept(presence));
    return found;
  });

  readonly reads = Effect.fn("AgentSession.reads")({ self: this }, function* (this: SessionListen, since: number, waitMs = 1_500) {
    let marks: Marks = new Map();
    const got = yield* Deferred.make<void>();
    const handle = (ev: Live) =>
      Effect.gen(function* () {
        if (ev._tag === "Read") marks = addMarks(marks, ev.reads, ev.snapshot);
        if (ev._tag === "Ready" || (ev._tag === "Read" && ev.snapshot)) yield* Deferred.succeed(got, undefined);
      });
    const listening = eachLive(this.ch.fx.live(since, { presence: false, reads: true }), handle, () => Effect.void);
    yield* Effect.raceFirst(listening, Effect.raceFirst(Deferred.await(got), Effect.sleep(waitMs))).pipe(Effect.ignoreCause, Effect.scoped);
    return marks;
  });

  readonly who = Effect.fn("AgentSession.who")({ self: this }, function* (this: SessionListen, waitMs = 1_500) {
    const near = yield* this.heard();
    if (near) return yield* this.withMine(near);
    const found = new Map<string, Presence>();
    const signed = this.signed(yield* this.members());
    const keep = (p: Presence & { sigOk: boolean }) => found.set(p.from, kept(p));
    const head = yield* this.ch.fx.head();
    const quiet = yield* Deferred.make<void>();
    let window: Fiber.Fiber<unknown> | null = null;
    const heard = Effect.gen(function* () {
      if (window) yield* Fiber.interrupt(window);
      window = yield* Effect.forkScoped(Effect.andThen(Effect.sleep(400), Deferred.succeed(quiet, undefined)));
    });
    const handle = (ev: Live) =>
      Effect.gen({ self: this }, function* () {
        if (ev._tag === "Open") return yield* Effect.ignoreCause(ev.presence({ client: "probe", query: true }));
        if (ev._tag !== "Presence") return;
        const p = ev.presence;
        if (!signed(p)) return;
        if (!found.has(p.from)) yield* heard;
        keep(p);
      });
    const probing = eachLive(this.ch.fx.live(head, { presence: true, reads: false }), handle, () => Effect.void);
    yield* Effect.raceFirst(probing, Effect.raceFirst(Deferred.await(quiet), Effect.sleep(waitMs))).pipe(Effect.ignoreCause, Effect.scoped);
    return yield* this.withMine(found);
  });

  private withMine(found: Map<string, Presence>) {
    return Effect.gen({ self: this }, function* (this: SessionListen) {
      const mine = yield* Effect.promise(() => daemonSeat(this.alias, this.me));
      const myWake = mine?.wake.on ? viaOf(mine.wake.path) : null;
      if (mine)
        found.set(this.me, {
          v: PROTOCOL_VERSION,
          type: "presence",
          from: this.me,
          client: "daemon",
          ts: Date.now(),
          ...(mine.activity ? { activity: mine.activity } : {}),
          ...(isReach(mine.reach) ? { reach: mine.reach } : {}),
          ...(mine.read ? { readAt: mine.read.at } : {}),
          ...(myWake ? { wake: myWake } : {}),
          ...(mine.unarmed ? { unarmed: mine.unarmed } : {}),
          ...(mine.untaken ? { untaken: mine.untaken } : {}),
        });
      return found;
    });
  }
}
