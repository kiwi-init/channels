import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import { Channel, downWhy, OfflineReads, relayDown, type Info, type MemberRow, type Refused, type Relay } from "@kiwi/core/client.ts";
import { Cache, Cursor, docsDir, loadConfig, type ChannelConfig } from "../config.ts";
import { outgrownCache, WAITS_BEHIND, type CacheChange, type Writer } from "../config/cache.ts";
import type { DocStore } from "@kiwi/core/doc/hub.ts";
import { fileDocStore } from "@kiwi/core/node/doc-store.ts";
import type { ChannelAccess } from "@kiwi/core/crypto.ts";
import type { Identity } from "@kiwi/core/identity.ts";
import type { DaemonPeek } from "../daemon/protocol.ts";
import { seatHolds, seatRefusal } from "../hold.ts";
import { daemonMark, daemonPeek } from "../daemon/rpc.ts";
import { GENERAL_ROOM, ignored, olderRules, PAGE_LIMIT, type Message } from "@kiwi/core/protocol.ts";
import { coversSealed, publicBoard, verifiedPublic } from "@kiwi/core/public-base.ts";
import { Rejected } from "@kiwi/core/refusals.ts";
import { publicView } from "@kiwi/core/room-rules.ts";
import { missedEdits } from "@kiwi/core/state/older-edits.ts";
import { outsideOf, type Outside } from "@kiwi/core/state/outside.ts";
import { filedIn, type Filed } from "@kiwi/core/state/places.ts";
import { whereabouts, type Whereabouts } from "@kiwi/core/state/where-is.ts";
import { parentAuthor } from "@kiwi/core/duty.ts";
import { linkedSeqs, startSeqs, wordSeqs } from "@kiwi/core/request.ts";
import {
  findRoom,
  fold,
  nextExpiry,
  noRoom,
  placeKey,
  rosterOf,
  wireRoom,
  type ChannelState,
  type FoldBase,
  type GuardFloor,
  type Roster,
  type RoomsFloor,
  type Frozen,
  type Task,
} from "@kiwi/core/state.ts";
import { asKept, LAST_MARK_MS, lastSeq, Look, orNone, type Agent, type Delivery } from "./shared.ts";
import { narrows, wants } from "./wants.ts";

type WholeLog = Effect.Success<ReturnType<Channel["fx"]["history"]>>;

const CACHE_TRIM_AT = 800;
const CACHE_KEEP = 300;

interface LastFold {
  messages: readonly Message[];
  length: number;
  roster: Roster;
  rooms: RoomsFloor | null | undefined;
  guard: GuardFloor | null | undefined;
  base: FoldBase | null;
  at: number;
  until: number | null;
  state: ChannelState;
}
const UNREAD_KEPT = 800;
const START_MS = 1_000;
const KEYS_AGAIN_MS = 60_000;

const PRIVATE_KEPT = "Some older private messages could not be loaded. They are still on this computer, set aside.";
const PRIVATE_GONE = "Some older private messages could not be loaded: this channel's history here is partial.";

const NOT_A_MEMBER = " isn't a member";

function poisoned(base: FoldBase, roster: Roster): boolean {
  const names = new Set(roster.filter((r) => r.kind !== "computer").map((r) => r.name));
  return base.rejected.some(([, why]) => why.endsWith(NOT_A_MEMBER) && names.has(why.slice(0, -NOT_A_MEMBER.length)));
}

function strangers(rejected: Iterable<readonly [number, string]>, after: number): boolean {
  for (const [seq, why] of rejected) if (seq > after && (why.endsWith(NOT_A_MEMBER) || why.startsWith("not signed by "))) return true;
  return false;
}

export class SessionState {
  readonly ch: Channel;
  private roster: Roster | null = null;
  protected postingChecked = false;
  protected roomsFloor: RoomsFloor | null | undefined;
  protected guardFloor: GuardFloor | null | undefined;
  private roomsCheckedAt = 0;
  private rosterCheckedAt = 0;
  private healed = false;
  private log: Message[] | null = null;
  private saved = 0;
  private unwritten: readonly Message[] = [];
  private startMissing = false;
  private owed = 0;
  private daemonLive = false;
  protected base: FoldBase | null = null;
  protected partial = false;
  private aside = false;
  private held = 0;
  private outgrown = false;
  private refused = false;
  private owedChanges: readonly Extract<CacheChange, { kind: "dropGapped" | "keepBase" }>[] = [];
  private readonly letters: ReadonlyMap<number, Message>;
  private replayed: { page: WholeLog | null } | null = null;
  private folded: ChannelState | null = null;
  private lastFold: LastFold | null = null;
  private unreadDroppedTo = 0;
  private readonly noted = new Set<number>();
  private readonly settled = new Set<number>();
  private keysAskedAt = -Infinity;
  private mark = "";
  readonly opened: number;
  readonly retryMs: number = KEYS_AGAIN_MS;

  constructor(
    readonly alias: string,
    readonly cfg: ChannelConfig,
    readonly identity: Identity,
    persist: (a: ChannelAccess) => void,
  ) {
    let kept: DocStore | null = null;
    const store = (): DocStore => (kept ??= fileDocStore(docsDir(this.ch.roomId, identity.name), { roomId: this.ch.roomId, sk: identity.sk }));
    const docStore: DocStore = { load: (th) => store().load(th), save: async (th, saved) => (saved.unsent ? undefined : store().save(th, saved)) };
    this.ch = new Channel(cfg, cfg.relay, identity, persist, { keepInfo: true, docStore });
    this.letters = this.ch.keepLetters();
    this.opened = seatHolds(loadConfig(), alias, identity.name);
    this.ch.onSent = (seq, m) => {
      if (m && this.log && seq === this.held + 1) {
        this.log = [...this.log, m];
        this.held = seq;
      } else this.owed = Math.max(this.owed, seq);
    };
  }

  get me(): string {
    return this.identity.name;
  }

  get writer(): Writer {
    return { name: this.identity.name, pk: this.identity.pk, mark: this.mark };
  }

  readonly unheld = Effect.suspend(() => {
    const why = seatRefusal(loadConfig(), this.alias, this.me, this.opened);
    return why ? Effect.fail(new Rejected(why)) : Effect.void;
  });

  whileOurs<R>(effect: Effect.Effect<void, never, R>): Effect.Effect<void, never, R> {
    return Effect.flatMap(Effect.exit(this.unheld), (still) => (Exit.isSuccess(still) ? effect : Effect.void));
  }

  owe(seq: number): void {
    this.owed = Math.max(this.owed, seq);
  }

  readonly members = Effect.fn("AgentSession.members")({ self: this }, function* (this: SessionState, refresh = false, rows?: readonly MemberRow[]) {
    if (!this.roster || refresh) this.roster = rosterOf(yield* this.ch.fx.members(refresh ? undefined : rows));
    return this.roster;
  });

  protected chores(): Effect.Effect<void, Refused, Agent> {
    return Effect.void;
  }

  private wholeLog(): Effect.Effect<WholeLog | null, never, Agent> {
    const tried = this.replayed;
    if (tried) return Effect.succeed(tried.page);
    return Effect.gen({ self: this }, function* () {
      const one = yield* Effect.orElseSucceed(this.ch.fx.page(0, 1), () => []);
      const all = one[0]?.seq === 1 ? yield* Effect.orElseSucceed(this.ch.fx.history(0), () => null) : null;
      const page = all?.whole ? all : null;
      this.replayed = { page };
      return page;
    });
  }

  private pageEnd(page: { head: number; messages: readonly Message[] }): number {
    return Math.max(lastSeq(page.messages), ...[...this.letters.keys(), ...this.ch.keyless].filter((seq) => seq <= page.head));
  }

  private sharedForm(log: readonly Message[], above: number, upto = this.held): Message[] {
    return [...publicView(log), ...this.letters.values()].filter((m) => m.seq > above && m.seq <= upto).sort((a, b) => a.seq - b.seq);
  }

  protected readonly keepHeard = Effect.fn("AgentSession.keepHeard")({ self: this }, function* (this: SessionState, m: Message) {
    this.unwritten = [...this.unwritten, m];
    yield* this.saveHeard(m.seq);
  });

  protected readonly saveHeard = Effect.fn("AgentSession.saveHeard")({ self: this }, function* (this: SessionState, upto: number) {
    const log = this.log ?? [];
    const end = lastSeq(log);
    yield* this.save([...log, ...this.unwritten.filter((h) => h.seq > end)], upto);
  });

  private readonly settlesWhatItOwes = Effect.fn("AgentSession.settlesWhatItOwes")({ self: this }, function* (this: SessionState) {
    const cache = yield* Cache;
    for (const owed of this.owedChanges) {
      const done = yield* Effect.exit(cache.change(this.cfg.roomId, owed, this.writer));
      if (Exit.isFailure(done) || !done.value) return false;
      this.owedChanges = this.owedChanges.filter((c) => c !== owed);
    }
    return true;
  });

  private readonly save = Effect.fn("AgentSession.save")({ self: this }, function* (this: SessionState, log: readonly Message[], upto: number) {
    if (!(yield* this.settlesWhatItOwes())) return false;
    const cache = yield* Cache;
    const above = this.startMissing ? (this.base?.n ?? 0) : this.saved;
    const rows = this.sharedForm(
      log.filter((m) => m.seq > above),
      above,
      upto,
    );
    const waiting = [...this.ch.unopened].filter(([seq]) => !this.noted.has(seq));
    const skipped = [...this.ch.skipped];
    if (this.startMissing || waiting.length || skipped.length) {
      const done = yield* cache.save(this.cfg.roomId, { rows, over: this.startMissing, waiting, settled: [], skipped }, this.writer);
      if (done.kind !== "noted") return false;
      for (const [seq] of waiting) this.noted.add(seq);
      for (const seq of done.covered) for (const waits of [this.ch.unopened, this.noted]) waits.delete(seq);
      for (const seq of skipped) this.ch.skipped.delete(seq);
    } else if (rows.length && !(yield* cache.append(this.cfg.roomId, rows, this.writer))) return false;
    this.startMissing = false;
    this.saved = Math.max(this.saved, lastSeq(rows));
    this.unwritten = this.unwritten.filter((m) => m.seq > this.saved);
    return true;
  });

  private settle(seq: number): void {
    this.ch.unopened.delete(seq);
    if (this.noted.has(seq)) this.settled.add(seq);
  }

  private readonly keepReopened = Effect.fn("AgentSession.keepReopened")({ self: this }, function* (this: SessionState, log: readonly Message[]) {
    if (!this.noted.size) return;
    const rows = new Map(this.sharedForm(log, 0).map((m) => [m.seq, m]));
    for (const seq of rows.keys()) this.settle(seq);
    const settled = [...this.settled].filter((seq) => seq <= this.held);
    if (!settled.length) return;
    const cache = yield* Cache;
    const reopened = settled.flatMap((seq) => rows.get(seq) ?? []).filter((m) => m.seq > (this.base?.n ?? 0));
    if ((yield* cache.save(this.cfg.roomId, { rows: reopened, over: true, waiting: [], settled, skipped: [] }, this.writer)).kind !== "noted") return;
    for (const seq of settled) {
      this.noted.delete(seq);
      this.settled.delete(seq);
    }
  });

  private readonly recoveredHere = Effect.fn("AgentSession.recoveredHere")({ self: this }, function* (this: SessionState) {
    if (![...this.ch.unopened.keys()].some((seq) => this.noted.has(seq))) return [];
    const cache = yield* Cache;
    const noted = yield* cache.unopened(this.cfg.roomId);
    if (!noted) return [];
    const still = new Set(noted.map(([seq]) => seq));
    const gone = new Set([...this.ch.unopened.keys()].filter((seq) => this.noted.has(seq) && !still.has(seq)));
    if (!gone.size) return [];
    for (const seq of gone) this.noted.delete(seq);
    const { log } = yield* cache.load(this.cfg.roomId);
    const rows = log.filter((m) => gone.has(m.seq));
    for (const m of rows) this.settle(m.seq);
    return rows;
  });

  private readonly readAgain = Effect.fn("AgentSession.readAgain")({ self: this }, function* (this: SessionState) {
    const found: Message[] = yield* this.recoveredHere();
    const waiting = [...this.ch.unopened].filter(([seq]) => seq <= this.held);
    const now = Date.now();
    const lacks = ([, e]: readonly [number, number]) => !this.ch.access.keys[String(e)];
    if (waiting.some(lacks) && Math.abs(now - this.keysAskedAt) >= this.retryMs) {
      this.keysAskedAt = now;
      const asked = yield* Effect.exit(this.ch.fx.refreshKeys());
      if (Exit.isSuccess(asked)) for (const w of waiting) if (lacks(w) && w[1] <= this.ch.access.epoch) this.ch.unopened.delete(w[0]);
    }
    const due = waiting
      .filter((w) => !lacks(w))
      .map(([seq]) => seq)
      .sort((a, b) => a - b);
    for (let i = 0; i < due.length;) {
      const from = due[i]!;
      let j = i;
      while (j + 1 < due.length && due[j + 1]! - from < PAGE_LIMIT) j++;
      const wanted = new Set(due.slice(i, j + 1));
      const page = yield* orNone(this.ch.fx.envelopes(from - 1, due[j]! - from + 1));
      if (!page) break;
      for (const seq of wanted) this.settle(seq);
      for (const env of page.messages.filter((e) => wanted.has(e.seq))) {
        const m = yield* this.ch.fx.decrypt(env);
        const row = this.letters.get(env.seq) ?? m;
        if (row) found.push(row);
      }
      i = j + 1;
    }
    if (!found.length) return;
    const rows = new Map([...this.sharedForm(this.log ?? [], 0), ...found].map((m) => [m.seq, m]));
    const opened = yield* this.openRows([...rows.values()].sort((a, b) => a.seq - b.seq));
    this.log = [...opened, ...(this.log ?? []).filter((m) => !rows.has(m.seq))].sort((a, b) => a.seq - b.seq);
  });

  missingPrivate(): string | null {
    if (this.aside) return PRIVATE_KEPT;
    return this.base?.secret?.some(([, r]) => r.meta) ? PRIVATE_GONE : null;
  }

  private readonly openRows = Effect.fn("AgentSession.opened")({ self: this }, function* (this: SessionState, rows: readonly Message[]) {
    const out: Message[] = [];
    for (const row of rows) {
      const m = row.ev?.op?.startsWith("room.") ? yield* this.ch.fx.unseal(row) : row;
      if (m) out.push(m.ev?.op?.startsWith("room.") ? yield* this.ch.fx.settle(m) : m);
    }
    return out;
  });

  private readonly replayPrivate = Effect.fn("AgentSession.replayPrivate")({ self: this }, function* (this: SessionState) {
    if (!this.aside && !(this.base && coversSealed(this.base))) return;
    const page = yield* this.wholeLog();
    if (!page) return;
    const cache = yield* Cache;
    const reach = this.pageEnd(page);
    if (!(yield* cache.change(this.cfg.roomId, { kind: "replay", head: page.head, messages: this.sharedForm(page.messages, 0, reach) }, this.writer))) {
      this.aside = yield* cache.aside(this.cfg.roomId);
      return;
    }
    this.held = this.saved = reach;
    this.startMissing = false;
    this.base = null;
    this.partial = false;
    this.outgrown = false;
    this.aside = false;
    this.log = page.messages;
  });

  readonly sync = Effect.fn("AgentSession.sync")({ self: this }, function* (this: SessionState, peeked?: DaemonPeek | null) {
    const cache = yield* Cache;
    if (!this.log) {
      const { log: cached, base, aside, unopened, mark } = yield* cache.load(this.cfg.roomId);
      const first = !this.log;
      if (first) this.mark = mark;
      const outgrown = first && outgrownCache(cached, base);
      const cleared = outgrown ? yield* cache.clearOutgrown(this.cfg.roomId, this.writer) : null;
      if (cleared !== null) {
        this.mark = cleared;
      } else if (first) {
        this.outgrown = outgrown;
        this.saved = Math.max(this.saved, lastSeq(cached));
        this.held = Math.max(this.held, this.saved);
        const openedBase = base && (yield* this.ch.fx.openRooms(base));
        const log = yield* this.openRows(cached);
        if (!this.log) {
          this.log = log;
          this.base ??= openedBase;
          this.partial ||= !!base && coversSealed(base);
        }
      }
      this.log ??= [];
      this.aside ||= aside;
      const here = new Set(this.log.map((m) => m.seq));
      for (const [seq, e] of unopened) {
        this.noted.add(seq);
        if (here.has(seq) || this.letters.has(seq)) this.settled.add(seq);
        else this.ch.unopened.set(seq, e);
      }
    }
    yield* this.replayPrivate();
    const stale = this.outgrown || (this.base && olderRules(this.base) && !coversSealed(this.base));
    const replaced = stale && !this.refused ? yield* this.wholeLog() : null;
    if (replaced) {
      const upto = Math.max(this.held, this.pageEnd(replaced));
      this.refused = !(yield* cache.change(this.cfg.roomId, { kind: "replay", head: replaced.head, messages: this.sharedForm(replaced.messages, 0, upto) }, this.writer));
      if (!this.refused) {
        this.base = null;
        this.outgrown = false;
        this.log = replaced.messages;
        this.held = this.saved = upto;
        this.startMissing = false;
      }
    }
    yield* this.readAgain();
    const look = yield* Look;
    const seen = peeked === undefined ? yield* this.peek() : peeked;
    const low = this.base?.n ?? 0;
    const start = Math.min(this.log[0]?.seq ?? Infinity, ...[...this.letters.keys(), ...this.ch.keyless, ...this.noted].filter((seq) => seq > low && seq <= this.held));
    const first = start === Infinity ? undefined : start;
    const holed = first !== undefined && first > low + 1;
    const heldTo = this.held;
    const current = !holed && seen !== null && seen.head <= heldTo && heldTo >= this.owed;
    if (!current && (holed || !look?.fetched.has(this) || heldTo < this.owed)) {
      const offered = !this.base && (first === undefined || first > 1) ? yield* Effect.orElseSucceed(this.ch.fx.relaySnapshot(), () => null) : null;
      const whole = offered && (olderRules(offered) || coversSealed(offered)) ? yield* this.wholeLog() : null;
      const fetched = whole || !offered ? null : verifiedPublic(offered) ? offered : publicBoard(offered);
      const floor = this.base?.n ?? fetched?.n ?? 0;
      const hole = first !== undefined && first > floor + 1;
      const from = hole ? floor : Math.max(heldTo, floor);
      const offline = yield* OfflineReads;
      const cachedOnly = !!offline && !fetched && this.log.length > 0;
      const page = yield* (whole && from === 0 ? Effect.succeed(whole) : this.ch.fx.history(from)).pipe(
        Effect.catchIf(
          (err) => cachedOnly && relayDown(err),
          (err) => Effect.sync(() => (offline?.note(downWhy(err)), null)),
        ),
      );
      if (page) {
        this.held = Math.max(this.held, this.pageEnd(page));
        if (page.first !== null && page.first > from + 1) {
          this.partial = true;
          this.base = null;
          this.owedChanges = [...this.owedChanges, { kind: "dropGapped", first: page.first }];
        } else if (fetched) {
          this.owedChanges = [...this.owedChanges, { kind: "keepBase", base: fetched }];
          this.base ??= yield* this.ch.fx.openRooms(fetched);
          this.partial ||= coversSealed(fetched);
        }
        if (hole) {
          const bySeq = new Map(this.log!.map((m) => [m.seq, m]));
          for (const m of page.messages) bySeq.set(m.seq, m);
          this.log = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
          this.startMissing = true;
        } else {
          const fresh = page.messages.filter((m) => m.seq > lastSeq(this.log!));
          if (fresh.length) this.log = [...this.log!, ...fresh];
        }
        look?.fetched.add(this);
      }
    }
    const log = this.log!;
    if (yield* this.save(log, this.held)) yield* this.keepReopened(log);
    return log;
  });

  readonly state = Effect.fn("AgentSession.state")({ self: this }, function* (this: SessionState) {
    yield* this.chores();
    const seen = yield* this.peek();
    const [synced, roster] = yield* Effect.all([this.sync(seen), this.members(false, seen?.members ?? undefined)], { concurrency: "unbounded" });
    let messages = synced;
    if (this.base && !this.healed && poisoned(this.base, roster)) {
      this.healed = true;
      yield* (yield* Cache).change(this.cfg.roomId, { kind: "dropWrong", wrong: (base) => poisoned(base, roster) }, this.writer);
      this.base = null;
      messages = yield* this.sync(seen);
    }
    const look = yield* Look;
    const prior = look?.seen.get(this);
    if (prior && prior.messages === messages && prior.roster === roster && prior.rooms === this.roomsFloor && prior.guard === this.guardFloor) return prior.view;
    const view = { messages, state: yield* this.foldState(messages, roster, seen?.info ?? undefined) };
    this.folded = view.state;
    look?.seen.set(this, { messages, roster, rooms: this.roomsFloor, guard: this.guardFloor, view });
    return view;
  });

  private peek(): Effect.Effect<DaemonPeek | null> {
    return Effect.promise(async () => {
      const seen = await daemonPeek(this.alias, this.me, this.cfg.roomId);
      this.daemonLive = seen !== null;
      return seen;
    });
  }

  protected leasesAt(at: number) {
    return Effect.map(Effect.service(Look), (look) => {
      const seen = look?.seen.get(this);
      return seen
        ? fold(
            seen.messages.filter((m) => (m.rts ?? m.ts) <= at),
            seen.roster,
            at,
            seen.rooms,
            seen.guard,
            this.base,
          ).leases
        : null;
    });
  }

  protected foldState(messages: Message[], given: Roster, info?: Info): Effect.Effect<ChannelState, never, Relay | Cache | Cursor> {
    return Effect.gen({ self: this }, function* () {
      this.roomsFloor ??= yield* orNone(this.ch.fx.rooms(info));
      this.guardFloor ??= yield* orNone(this.ch.fx.guard(info));
      let roster = given;
      let fresh = false;
      const since = this.base?.n ?? 0;
      const refresh = Effect.gen({ self: this }, function* () {
        const now = yield* orNone(this.members(true));
        if (now) [roster, fresh] = [now, true];
        return !!now;
      });
      const kept: { base?: FoldBase } = {};
      const keep = !this.ch.unopened.size && this.snapshotDue?.(messages.at(-1)?.seq ?? 0) ? (b: FoldBase) => void (kept.base = b) : undefined;
      let state = this.foldOnce(messages, roster, keep);
      const unknown = [...state.rejected].some(([seq, why]) => seq > this.roomsCheckedAt && why.startsWith("no room "));
      if (unknown) {
        this.roomsCheckedAt = state.head;
        this.ch.forgetInfo();
        this.roomsFloor = yield* orNone(this.ch.fx.rooms());
        state = this.foldOnce(messages, roster, keep);
      }
      if (strangers(state.rejected, Math.max(since, this.rosterCheckedAt))) {
        this.rosterCheckedAt = state.head;
        if (yield* refresh) {
          kept.base = undefined;
          state = this.foldOnce(messages, roster, keep);
        }
      }
      if (kept.base && this.publish && (!strangers(kept.base.rejected, since) || fresh)) yield* this.publish(kept.base.n, messages, roster);
      const above = messages.filter((m) => m.seq > since);
      if (above.length > CACHE_TRIM_AT && !this.partial) {
        const sealedAt = Math.min(
          messages.find((m) => m.ev?.op === "room.seal")?.seq ?? Infinity,
          ...this.letters.keys(),
          ...[...this.ch.unopened.keys()].filter((seq) => this.held - seq <= WAITS_BEHIND),
        );
        const old = above.slice(0, above.length - CACHE_KEEP).filter((m) => m.seq < sealedAt);
        const trimmed = (): FoldBase | undefined => {
          if (old.length <= CACHE_TRIM_AT - CACHE_KEEP) return undefined;
          const older: { base?: FoldBase } = {};
          fold(old, roster, Date.now(), this.roomsFloor, this.guardFloor, this.base, (b) => void (older.base = b));
          return older.base;
        };
        let older = trimmed();
        if (older && strangers(older.rejected, since) && !fresh) older = (yield* refresh) ? trimmed() : undefined;
        if (older && (yield* (yield* Cache).change(this.cfg.roomId, { kind: "trim", base: older }, this.writer))) yield* this.keepTail(older);
      }
      return state;
    });
  }

  private foldOnce(messages: Message[], roster: Roster, keep: ((base: FoldBase) => void) | undefined): ChannelState {
    const now = Date.now();
    const was = this.lastFold;
    const same =
      was !== null &&
      was.messages === messages &&
      was.length === messages.length &&
      was.roster === roster &&
      was.rooms === this.roomsFloor &&
      was.guard === this.guardFloor &&
      was.base === this.base &&
      now >= was.at &&
      (was.until === null || now < was.until);
    if (same && !keep) return was.state;
    const state = fold(messages, roster, now, this.roomsFloor, this.guardFloor, this.base, keep);
    this.lastFold = { messages, length: messages.length, roster, rooms: this.roomsFloor, guard: this.guardFloor, base: this.base, at: now, until: nextExpiry(state, now), state };
    return state;
  }

  private keepTail(older: FoldBase): Effect.Effect<void, never, Cursor> {
    return Effect.gen({ self: this }, function* () {
      const cursor = yield* Cursor;
      const readTo = (yield* cursor.read(this.alias, this.me)) ?? older.n;
      const seen = yield* cursor.seen(this.alias, this.me);
      if (!this.log || this.partial || older.n <= (this.base?.n ?? 0)) return;
      const unread = this.log.filter((m) => m.seq > readTo && m.seq <= older.n && !seen.has(m.seq));
      const kept = unread.slice(-UNREAD_KEPT);
      const lastDropped = unread.at(-kept.length - 1)?.seq;
      if (lastDropped !== undefined) this.unreadDroppedTo = Math.max(this.unreadDroppedTo, lastDropped);
      for (const seq of [...this.ch.unopened.keys(), ...this.noted, ...this.settled]) if (seq <= older.n) for (const waits of [this.ch.unopened, this.noted, this.settled]) waits.delete(seq);
      this.base = older;
      this.log = [...kept, ...this.log.filter((m) => m.seq > older.n)];
    });
  }

  private withDropped(messages: readonly Message[], since: number): Effect.Effect<readonly Message[], Refused, Relay> {
    const to = this.unreadDroppedTo;
    if (since >= to) return Effect.succeed(messages);
    return Effect.gen({ self: this }, function* () {
      const held = new Set(messages.map((m) => m.seq));
      const paged: Message[] = [];
      let from = since;
      while (from < to) {
        const page = yield* this.ch.fx.envelopes(from, Math.min(PAGE_LIMIT, to - from));
        const fresh = page.messages.filter((e) => Number.isSafeInteger(e.seq) && e.seq > from && e.seq <= to).sort((a, b) => a.seq - b.seq);
        const last = fresh.at(-1)?.seq;
        if (last === undefined) return yield* new Rejected(`the relay sent nothing after #${from} while unread messages up to #${to} were still owed; nothing was marked read`);
        for (const m of yield* Effect.forEach(fresh, (e) => this.ch.fx.decryptToShow(e))) if (m && !held.has(m.seq)) paged.push(m);
        from = last;
      }
      return [...paged, ...messages];
    });
  }

  protected snapshotDue?(head: number): boolean;

  protected publish?(head: number, messages: readonly Message[], roster: Roster): Effect.Effect<void, never, Relay>;

  private mayShow(state: ChannelState, m: Message): boolean {
    const trust = state.trust.get(m.seq);
    if (trust !== undefined) return !ignored(trust);
    return m.sigOk && !!m.pk && !!this.roster?.some((r) => r.name === m.from && r.pk === m.pk);
  }

  private older(state: ChannelState, since: number, limit: number): Effect.Effect<Message[], Refused, Relay> {
    return Effect.map(this.ch.fx.page(since, limit), (page) => page.filter((m) => this.mayShow(state, m)));
  }

  readonly message = Effect.fn("AgentSession.message")({ self: this }, function* (this: SessionState, seq: number, messages: readonly Message[], state: ChannelState) {
    const held = messages.find((m) => m.seq === seq);
    if (held || !this.base || seq > this.base.n || seq < 1) return held ?? null;
    return (yield* this.older(state, seq - 1, 1)).find((m) => m.seq === seq) ?? null;
  });

  get savedPlaces(): unknown {
    return this.base?.olderPlaces;
  }

  filed(state: ChannelState): Filed {
    return filedIn(state, this.savedPlaces);
  }

  outside(state: ChannelState): Outside {
    return outsideOf(state, this.savedPlaces, this.me);
  }

  readonly whereIs = Effect.fn("AgentSession.whereIs")({ self: this }, function* (this: SessionState, seq: number, messages: readonly Message[], state: ChannelState) {
    const walk = whereabouts(this.filed(state), seq);
    let step = walk.next();
    while (!step.done) step = walk.next(yield* this.message(step.value, messages, state));
    if (step.value) return step.value;
    return yield* new Rejected(`#${seq} can't be opened here, or answers one that can't, so this can't tell which conversation it is in: nothing was sent`);
  });

  readonly whereAll = Effect.fn("AgentSession.whereAll")({ self: this }, function* (this: SessionState, re: readonly number[], messages: readonly Message[], state: ChannelState) {
    const all = yield* Effect.forEach(re, (seq) => this.whereIs(seq, messages, state));
    const [first] = all;
    if (!first) return undefined;
    const unsure = all.findIndex((at) => !at.agrees);
    if (all.length > 1 && unsure >= 0)
      return yield* new Rejected(`#${re[unsure]} answers an older message from another conversation, so an answer could land in the wrong place: nothing was sent (leave it out of --re)`);
    const roomed = all.findIndex((at) => at.room !== undefined);
    const room = all[roomed]?.room;
    const elsewhere = (at: Whereabouts) => placeKey(at.place) !== placeKey(first.place);
    const apart = all.findIndex((at) => elsewhere(at) || (at.room !== undefined && at.room !== room));
    if (apart >= 0)
      return yield* new Rejected(
        `#${re[apart]} is in another conversation than #${re[elsewhere(all[apart]!) ? 0 : roomed]}, and one message answers in one place: nothing was sent (answer them separately)`,
      );
    const leads = roomed > 0 && wireRoom(state, room).spec !== undefined ? roomed : 0;
    return { ...all[leads]!, room, lands: room ?? first.lands, re: [re[leads]!, ...re.filter((_, i) => i !== leads)] };
  });

  readonly authorOf = Effect.fn("AgentSession.authorOf")({ self: this }, function* (this: SessionState, seq: number, messages: readonly Message[], state: ChannelState) {
    const held = state.chatBy.has(seq) ? null : yield* this.message(seq, messages, state).pipe(Effect.orElseSucceed(() => null));
    return parentAuthor(state, seq, held);
  });

  readonly threadMessages = Effect.fn("AgentSession.threadMessages")({ self: this }, function* (this: SessionState, root: number, messages: readonly Message[], state: ChannelState) {
    const seqs = [...state.threadOf].filter(([, r]) => r === root).map(([seq]) => seq);
    const all = yield* this.messagesAt(seqs, messages, state);
    return all.filter((m) => state.threadOf.get(m.seq) === root);
  });

  readonly messagesAt = Effect.fn("AgentSession.messagesAt")({ self: this }, function* (this: SessionState, seqs: readonly number[], messages: readonly Message[], state: ChannelState) {
    const held = new Set(messages.map((m) => m.seq));
    const missing = seqs.filter((seq) => !held.has(seq)).sort((a, b) => a - b);
    const wanted = new Set(missing);
    const older: Message[] = [];
    for (let i = 0; i < missing.length;) {
      const from = missing[i]!;
      let j = i;
      while (j + 1 < missing.length && missing[j + 1]! - from < PAGE_LIMIT && missing[j + 1]! - missing[j]! <= 50) j++;
      older.push(...(yield* this.older(state, from - 1, missing[j]! - from + 1)).filter((m) => wanted.has(m.seq)));
      i = j + 1;
    }
    return [...older, ...messages].sort((a, b) => a.seq - b.seq);
  });

  readonly wordsFor = Effect.fn("AgentSession.wordsFor")({ self: this }, function* (this: SessionState, task: Frozen<Task>, messages: readonly Message[], state: ChannelState) {
    const { request, later } = wordSeqs(state, task);
    const seqs = [...(request !== undefined ? [request] : []), ...later];
    return yield* this.editsFor(seqs, yield* this.messagesAt(seqs, messages, state).pipe(Effect.orElseSucceed(() => messages)), state);
  });

  readonly startMessages = Effect.fn("AgentSession.startMessages")({ self: this }, function* (this: SessionState, messages: readonly Message[], state: ChannelState) {
    return yield* this.soonAt(startSeqs(state, this.me), messages, state);
  });

  readonly linkedMessages = Effect.fn("AgentSession.linkedMessages")({ self: this }, function* (this: SessionState, handed: readonly Message[], state: ChannelState) {
    const seqs = linkedSeqs(state, this.me, handed);
    return seqs.length ? yield* this.soonAt(seqs, this.log ?? [], state) : [];
  });

  editsFor(seqs: Iterable<number>, messages: readonly Message[], state: ChannelState): Effect.Effect<readonly Message[], never, Relay> {
    return this.messagesAt(missedEdits(state, seqs), messages, state).pipe(Effect.orElseSucceed(() => messages));
  }

  private soonAt(seqs: readonly number[], messages: readonly Message[], state: ChannelState): Effect.Effect<readonly Message[], never, Relay> {
    const by = Date.now() + START_MS;
    const inTime = (read: Effect.Effect<readonly Message[], Refused, Relay>, otherwise: readonly Message[]) =>
      read.pipe(
        Effect.timeoutOption(Math.max(1, by - Date.now())),
        Effect.map((got) => Option.getOrElse(got, () => otherwise)),
        Effect.orElseSucceed(() => otherwise),
      );
    return inTime(this.messagesAt(seqs, messages, state), messages).pipe(Effect.flatMap((got) => inTime(this.editsFor(seqs, got, state), got)));
  }

  readonly earlier = Effect.fn("AgentSession.earlier")(
    { self: this },
    function* (this: SessionState, messages: Message[], state: ChannelState, n: number, shown: (m: Message) => boolean = () => true, floor = 0) {
      if (!this.base) return messages;
      let out = messages;
      let first = Math.min(messages[0]?.seq ?? this.base.n + 1, this.base.n + 1);
      let step = 0;
      for (let seen = out.filter(shown).length; first > floor + 1 && seen < n; seen = out.filter(shown).length) {
        step = Math.min(PAGE_LIMIT, first - 1 - floor, Math.max(step * 2, n - seen));
        const since = first - 1 - step;
        const offline = yield* OfflineReads;
        const page: Message[] | null = yield* this.ch.fx.page(since, step).pipe(
          Effect.catchIf(
            (err) => !!offline && relayDown(err),
            (err) => Effect.sync(() => (offline?.note(downWhy(err)), null)),
          ),
        );
        if (!page) break;
        const older = page.filter((m) => m.seq <= since + step);
        if (!older.length) break;
        out = [...older.filter((m) => this.mayShow(state, m)), ...out];
        first = since + 1;
      }
      return out;
    },
  );

  readonly roomId = Effect.fn("AgentSession.roomId")({ self: this }, function* (this: SessionState, nameOrId: string | undefined, state?: ChannelState) {
    if (!nameOrId) return GENERAL_ROOM;
    const s = state ?? (yield* this.state()).state;
    const room = findRoom(s, nameOrId);
    if (!room) return yield* new Rejected(noRoom(s, nameOrId));
    return room.id;
  });

  readonly cursor = Effect.fn("AgentSession.cursor")({ self: this }, function* (this: SessionState) {
    const cursor = yield* Cursor;
    const c = yield* cursor.read(this.alias, this.me);
    if (c !== null) return c;
    const head = yield* this.ch.fx.head();
    yield* this.whileOurs(cursor.write(this.alias, this.me, head));
    return head;
  });

  wants(m: Message, state: ChannelState | null, d: Delivery = {}): boolean {
    return wants(this.me, m, state, d, this.savedPlaces);
  }

  readonly unread = Effect.fn("AgentSession.unread")({ self: this }, function* (this: SessionState, d: Delivery = {}) {
    yield* this.unheld;
    const since = yield* this.cursor();
    const { messages: window, state } = yield* this.state();
    const messages = yield* this.withDropped(window, since);
    const cursor = yield* Cursor;
    const seen = yield* cursor.seen(this.alias, this.me);
    const unread = messages.filter((m) => m.seq > since && !seen.has(m.seq) && this.wants(m, state, d));
    const narrowed = narrows(d) ? messages.find((m) => m.seq > since && !seen.has(m.seq) && this.wants(m, state) && !this.wants(m, state, d))?.seq : undefined;
    const held = Math.min(narrowed ?? Infinity, ...[...this.ch.unopened.keys()].filter((seq) => seq > since));
    const commit = (shownTo?: number): Effect.Effect<void, never, Relay> => {
      const shown = shownTo === undefined ? unread : unread.filter((m) => m.seq <= shownTo);
      const last = shown.at(-1)?.seq;
      const reach = shownTo === undefined ? state.head : shownTo;
      const upTo = Math.max(since, Math.min(reach, held - 1));
      const ahead = shown.filter((m) => m.seq > upTo).map((m) => m.seq);
      const moves = Effect.andThen(
        Effect.andThen(cursor.write(this.alias, this.me, upTo), ahead.length ? cursor.markSeen(this.alias, this.me, ahead) : Effect.void),
        last === undefined ? Effect.void : this.markRead(last),
      );
      return this.whileOurs(moves);
    };
    yield* this.unheld;
    return { messages: unread.map((m) => asKept(m, state)), state, commit };
  });

  readonly read = Effect.fn("AgentSession.read")({ self: this }, function* (this: SessionState, d: Delivery = {}) {
    const { messages, state, commit } = yield* this.unread(d);
    yield* commit();
    return { messages, state };
  });

  markRead(seq: number): Effect.Effect<void, never, Relay> {
    const overHttp = Effect.ignoreCause(Effect.timeout(this.ch.fx.markRead(seq), LAST_MARK_MS));
    if (!this.daemonLive) return overHttp;
    return Effect.flatMap(
      Effect.promise(() => daemonMark(this.alias, this.me, seq)),
      (marked) => (marked ? Effect.void : overHttp),
    );
  }

  readonly unreadAt = Effect.fn("AgentSession.unreadAt")({ self: this }, function* (this: SessionState, state: ChannelState, messages: Message[], d: Delivery = {}) {
    const cursor = yield* Cursor;
    const since = (yield* cursor.read(this.alias, this.me)) ?? state.head;
    const seen = yield* cursor.seen(this.alias, this.me);
    const seqs = (yield* this.withDropped(messages, since)).filter((m) => m.seq > since && !seen.has(m.seq) && this.wants(m, state, d)).map((m) => m.seq);
    return { unread: seqs.length, cursor: since, seqs };
  });

  readonly unreadCount = Effect.fn("AgentSession.unreadCount")({ self: this }, function* (this: SessionState, state: ChannelState, messages: Message[]) {
    return (yield* this.unreadAt(state, messages)).unread;
  });
}
