import { BASE_WIRE_VERSION, baseFromWire, readableWire, toWire } from "@kiwi/core/base-wire.ts";
import type { CachedKept, CachedRow, Unread } from "@kiwi/core/cache-row.ts";
import { ChannelGone, type RoomsSetting, type SendOptions } from "@kiwi/core/client.ts";
import type { JoinRequest, Member } from "@kiwi/core/membership.ts";
import { olderRules, type ChannelIcon, type Message, type StepReply } from "@kiwi/core/protocol.ts";
import { stepReplyText } from "@kiwi/app/step-reply.ts";
import { permissionReply } from "@kiwi/core/permission-answers.ts";
import { wakeList, type WakeState } from "@kiwi/core/phone-wake.ts";
import { isPerson, rootOf } from "@kiwi/core/room-rules.ts";
import { messageSentTo, openToAll, roomOfMessage } from "@kiwi/core/state/rooms.ts";
import { answerAddress, fold, MAIN, placeFromKey, taskId, type ChannelState, type FoldBase, type GuardFloor } from "@kiwi/core/state.ts";

import type { ChannelIdentityView, FollowEvent, WireError } from "../../desktop/src/bridge.ts";
import type { Keyring } from "../../desktop/src/keyring.ts";
import { usableBase } from "@kiwi/channel/base-plan.ts";
import { foldRoster } from "@kiwi/channel/fold-roster.ts";
import { hear, onlineByName, type Online } from "@kiwi/channel/online.ts";
import { newestFailed, trimmed } from "@kiwi/channel/trim.ts";
import type { TaskSend } from "@kiwi/channel/task-actions.ts";
import { approveTask, sendBackTask } from "@kiwi/channel/task-sends.ts";
import { closedDigest } from "@kiwi/channel/task-digest.ts";
import { TEND_SAFETY_MS, tendOwned } from "@kiwi/app/approval-tend.ts";
import { ALLOW_ONCE, DENY } from "@kiwi/app/permission-settled.ts";
import { withRoomForTwo, type Aim } from "@kiwi/app/dm.ts";
import { dmPlan } from "@kiwi/app/dm-plan.ts";
import { READ_FLOOR } from "@kiwi/app/read-floor.ts";
import { downWhy } from "@kiwi/core/client/relay.ts";
import { quotedAbove } from "@kiwi/app/quoted.ts";
import { preview } from "../../ui/src/chat/preview.ts";
import { Showings } from "./decide.ts";
import { drop, lateFrom, lock, NONE_LATE, open, read, settle, type Late } from "./late.ts";
import { Older } from "./older.ts";
import { askedFor, STAND_AGAIN_MS, standAsk } from "./stand.ts";
import { isRoomKey, leadChatKey, personKeysFor, roomKeysFor, roomOfKey, roomView, roomWithPerson, spotOf, standLabel } from "./view.ts";
import { baseWithoutOldWords, changesIn, choicesIn, DELETION, keptWords, NO_CHANGES, readWords, withoutOldWords } from "./words.ts";
import type { CardView, Connection, Line, NeedView, OlderView, Picture, PressView, RoomView, ShownView, UnsureView } from "./wire.ts";

const WINDOW = 400;
const KEEP = 1_500;
const EMIT_MS = 60;
const RETRY_FIRST_MS = 500;
const RETRY_MOST_MS = 30_000;
const RESUME_VERSION = 2;
const WORDS_VERSION = 3;
const UNPROVEN_VERSION = 1;
const CONFIRM_MS = 10_000;
const PLACE_MS = 8_000;
const PLACE_LOOK_MS = 100;
const RELAY_KNOWS_MS = 50 * 60_000;

const merged = (prev: readonly Message[], more: readonly Message[]): Message[] => {
  const seen = new Set(prev.map((p) => p.seq));
  return [...prev, ...more.filter((m) => !seen.has(m.seq))].sort((a, b) => a.seq - b.seq);
};

const DECIDED = { approved: { what: "The approval of", not: "wasn't approved", again: "approve" }, rejected: { what: "The rejection of", not: "wasn't sent back", again: "send it back" } };

const WAITS = {
  soon: (who: string) => `This phone doesn't know yet if you and ${who} have a conversation of your own, so nothing was sent. Try again in a moment.`,
  left: (who: string) => `${who} isn't in the channel any more, so nothing was sent.`,
  old: (who: string) => `${who}'s app is too old for direct messages like this and has to be updated first, so nothing was sent.`,
  other: (who: string) => `More than one member here has been called ${who}, so nothing was sent.`,
  unclear: (who: string) => `More than one member here has been called ${who}, so nothing was sent.`,
  unmade: (who: string) => `The conversation with ${who} couldn't be started, so nothing was sent.`,
};

export class LaterError extends Error {
  constructor(
    readonly waits: keyof typeof WAITS,
    readonly who: string,
    readonly why = "",
  ) {
    super(why ? `${WAITS[waits](who)} (${why})` : WAITS[waits](who));
  }
}

export class SentError extends Error {
  constructor(
    readonly unsure: UnsureView,
    why?: string,
  ) {
    const { what, not, again } = DECIDED[unsure.verdict];
    const id = taskId(unsure.task);
    super(unsure.outcome === "late" ? `${what} ${id} was sent, but the channel hasn't confirmed it yet. Look at the task before you ${again} again.` : `${id} ${not}: ${why}`);
  }
}

async function within<T>(work: Promise<T>, ms: number, late: () => Error): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, fail) => {
    timer = setTimeout(() => fail(late()), ms);
  });
  try {
    return await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
  }
}

const errorText = (e: WireError): string => (e.kind === "gone" ? `the channel was ${e.why}` : e.message);

const seqOk = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 0;

interface Resume {
  since: number;
  last: number;
  base: FoldBase | null;
  covered: boolean;
  waits: number[];
  proven: boolean;
  words: Message[];
}

export interface Held {
  resume: CachedKept;
  rows: CachedRow[];
}

function resumeOf(x: unknown): Resume | null {
  if (!x || typeof x !== "object") return null;
  const r = x as Record<string, unknown>;
  const { since, last } = r;
  const proven = r.v === RESUME_VERSION || r.v === WORDS_VERSION;
  const words = readWords(r.words);
  if ((!proven && r.v !== UNPROVEN_VERSION) || !readableWire(r.bv) || !seqOk(since) || !seqOk(last) || since > last || !words) return null;
  const waits: unknown = proven ? r.waits : [];
  if (!Array.isArray(waits) || !waits.every(seqOk)) return null;
  const covered = proven && (since === 0 || (r.whole === true && r.base !== null));
  if (r.base === null) return { since, last, base: null, covered, waits, proven, words };
  const base = baseFromWire(r.base);
  return base && !olderRules(base) && base.n <= last ? { since, last, base, covered, waits, proven, words } : null;
}

function heldOf(x: unknown): { resume: unknown; rows: unknown[] } | null {
  if (!x || typeof x !== "object") return null;
  const h = x as { resume?: unknown; rows?: unknown };
  return h.resume && Array.isArray(h.rows) ? { resume: h.resume, rows: h.rows } : null;
}

type NeedsOf = (state: ChannelState, messages: readonly Message[], me: string, owner: boolean, requests: readonly JoinRequest[], roster: readonly Member[], now: number) => NeedView[];

const failedIn = (rows: readonly (Message | Unread | null)[]): number[] => rows.flatMap((m) => (m && "unread" in m && m.failed ? [m.seq] : []));

interface Answered {
  ask: Message;
  saidOpen: boolean;
  to?: Aim | null;
}

interface RoomHooks {
  emit: (room: RoomView) => void;
  lost: (code: string) => void;
  person: () => string | null;
  log: (line: string) => void;
  late?: (record: Late) => void;
  devices: (links: unknown) => void;
  needs?: NeedsOf;
  confirmMs?: number;
  settleMs?: number;
}

export class Room {
  private messages: Message[] = [];
  private roster: Member[] = [];
  private requests: JoinRequest[] = [];
  private base: FoldBase | null = null;
  private guard: GuardFloor | null = null;
  private rooms: RoomsSetting | null = null;
  private heard: ReadonlyMap<string, Online> = new Map();
  private connection: Connection = "connecting";
  private gone: "removed" | "closed" | null = null;
  private error: string | null = null;
  private head = 0;
  private since = 0;
  private first = Infinity;
  private last = 0;
  private upto = 0;
  private listed = false;
  private listing = 0;
  private kept: unknown = null;
  private resumed = false;
  private covered = false;
  private synced = false;
  private readonly later = new Map<number, CachedRow | null>();
  private failed = new Set<number>();
  private late: Late = NONE_LATE;
  private lateShown: ReadonlySet<number> = new Set();
  private lateTold: Late | null = null;
  private lateKnown = false;
  private readonly rows = new Map<number, CachedRow>();
  private sealed: { last: number; since: number; base: FoldBase | null; lines: number; changes: string; held: Held } | null = null;
  private view: RoomView | null = null;
  private readonly toldChanges = new Map<number, number>();
  private title: string;
  private icon: ChannelIcon | null = null;
  private stopLive: (() => void) | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private clock: ReturnType<typeof setInterval> | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private retryMs = RETRY_FIRST_MS;
  private closed = false;
  private state: ChannelState | null = null;
  private place = "main";
  private tending: Promise<void> | null = null;
  private tendAgain = false;
  private tendedAt = 0;
  private readonly told = new Set<string>();
  private readonly unfolded = new Map<number, (refused: string | null) => void>();
  private readonly showings: Showings;
  private readonly older: Older;

  constructor(
    private readonly keyring: Keyring,
    private readonly seat: ChannelIdentityView,
    private readonly hooks: RoomHooks,
  ) {
    this.title = seat.name ?? seat.label;
    this.showings = new Showings(hooks.settleMs);
    this.older = new Older({
      now: () => ({ state: this.settled(), places: this.base?.olderPlaces, me: this.me, head: this.head, held: this.messages }),
      rows: (before, limit) => this.keyring.olderRows(this.code, before, limit),
      open: (rows) => this.keyring.openRows(this.code, rows),
    });
  }

  get code(): string {
    return this.seat.code ?? "";
  }

  private get me(): string {
    return this.seat.idName ?? this.seat.label;
  }

  private get isOwner(): boolean {
    const access = this.seat.access as { ownerPk?: unknown } | undefined;
    return access?.ownerPk === this.seat.pk;
  }

  async start(kept?: unknown, late?: unknown): Promise<void> {
    this.kept = kept ?? null;
    this.lateTold = lateFrom(late);
    this.late = this.lateTold ?? NONE_LATE;
    this.lateKnown = this.lateTold !== null;
    this.schedule();
    this.clock = setInterval(() => {
      this.schedule();
      if (Date.now() - this.tendedAt >= TEND_SAFETY_MS) this.kick();
    }, 30_000);
    await this.connect();
  }

  nudge(): void {
    if (!this.retry) return;
    clearTimeout(this.retry);
    this.retry = null;
    this.retryMs = RETRY_FIRST_MS;
    void this.connect();
  }

  private async connect(): Promise<void> {
    try {
      await Promise.all([this.refreshRoster(), this.kept !== null ? this.resume() : null]);
      const head = await this.keyring.call(this.code, "head");
      this.head = head;
      if (!this.lateKnown) this.late = settle(this.late, head);
      this.lateKnown = true;
      if (!this.resumed || this.last > head || head - this.last > WINDOW) await this.fresh(head);
      void this.refreshInfo();
      if (this.closed) return;
      this.stopLive = this.keyring.follow(this.code, this.last, (ev) => this.on(ev));
      this.error = null;
      this.schedule();
    } catch (e) {
      if (e instanceof ChannelGone) return this.fail(e);
      this.schedule();
      this.error = e instanceof Error ? e.message : String(e);
      this.connection = "reconnecting";
      if (this.closed) return;
      this.retry = setTimeout(() => {
        this.retry = null;
        void this.connect();
      }, this.retryMs);
      this.retryMs = Math.min(this.retryMs * 2, RETRY_MOST_MS);
    }
  }

  private async fresh(head: number): Promise<void> {
    this.resumed = false;
    this.older.forget();
    this.messages = [];
    this.rows.clear();
    this.later.clear();
    this.failed.clear();
    this.base = null;
    this.since = Math.max(0, head - WINDOW);
    this.first = Infinity;
    this.last = this.since;
    this.upto = this.since;
    this.synced = false;
    if (this.since > 0) this.base = usableBase(await this.keyring.call(this.code, "snapshot").catch(() => null), this.since);
    this.covered = this.since === 0 || this.base !== null;
  }

  private async resume(): Promise<void> {
    const held = heldOf(this.kept);
    this.kept = null;
    if (!held) return;
    const at = resumeOf(await this.keyring.openKept(this.code, held.resume as CachedKept).catch(() => null));
    const opened = at ? await this.keyring.openRows(this.code, held.rows as CachedRow[]).catch(() => null) : null;
    if (!at || !opened || [...opened, ...at.words].some((m) => !m || m.seq <= at.since || m.seq > at.last)) {
      this.hooks.log("a channel's kept history didn't open, so it loads from the relay again");
      return;
    }
    this.messages = merged(
      at.words,
      opened.filter((m): m is Message => !!m && !("unread" in m) && !(m.ev?.op === "room.msg" && !m.sealed)),
    );
    this.rows.clear();
    for (const row of held.rows as CachedRow[]) this.rows.set(row.seq, row);
    this.later.clear();
    this.failed.clear();
    for (const m of opened) if (m && "unread" in m && m.later) this.later.set(m.seq, this.rows.get(m.seq) ?? null);
    const failed = failedIn(opened);
    const read = new Set([...this.messages.map((m) => m.seq), ...failed]);
    for (const seq of at.waits) if (!read.has(seq)) this.later.set(seq, this.rows.get(seq) ?? null);
    const waited = this.lateKnown ? this.late : lock(this.late, this.later.keys());
    this.late = open(waited, new Set(this.messages.map((m) => m.seq)));
    this.lateKnown = true;
    this.covered = at.covered;
    this.base = at.base;
    this.since = at.since;
    this.first = Math.min(...[...(held.rows as CachedRow[]), ...at.words].map((m) => m.seq));
    this.last = at.last;
    this.upto = at.last;
    this.head = Math.max(this.head, at.last);
    this.resumed = at.proven;
    this.cameFailed(failed);
  }

  changes(): string {
    return this.state ? changesIn(this.state) : NO_CHANGES;
  }

  tellAgain(): void {
    this.toldChanges.clear();
  }

  shown(): RoomView | null {
    this.settled();
    return this.view;
  }

  private settled(): ChannelState {
    if (this.state && !this.timer) return this.state;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    return this.flush();
  }

  async held(): Promise<Held | null> {
    const state = this.settled();
    const { last, since, base, messages } = this;
    const lines = messages.length;
    const changes = changesIn(state);
    const had = this.sealed;
    if (had && had.last === last && had.since === since && had.base === base && had.lines === lines && had.changes === changes) return had.held;
    const over = this.messages.length > WINDOW;
    const failed = [...this.failed].filter((seq) => seq > (base?.n ?? 0));
    const next = over ? trimmed(this.messages, foldRoster(this.roster.filter((m) => !m.unverified)), Date.now(), this.rooms, this.guard, base, WINDOW, 0, failed) : null;
    if (over && !next && !failed.length) return null;
    const cut = next ?? base;
    const from = over ? (cut?.n ?? 0) : -1;
    const choicesOf = choicesIn(messages, base);
    const words = messages.flatMap((m) => (m.seq > from ? (withoutOldWords(m, state, choicesOf) ?? []) : []));
    const replaced = new Set(words.map((m) => m.seq));
    if ([...messages.map((m) => m.seq), ...failed].some((seq) => seq > from && !this.rows.has(seq) && !replaced.has(seq))) return null;
    const rows = [...this.rows.values()].filter((r) => r.seq > from && r.seq <= last && !replaced.has(r.seq)).sort((a, b) => a.seq - b.seq);
    const resume = await this.keyring.keep(this.code, {
      v: words.length ? WORDS_VERSION : RESUME_VERSION,
      bv: BASE_WIRE_VERSION,
      since,
      last,
      base: cut ? toWire(baseWithoutOldWords(cut, state)) : null,
      waits: [...this.later.keys()],
      ...(this.covered ? { whole: true } : {}),
      ...(words.length ? { words: keptWords(words) } : {}),
    });
    if (!resume) return null;
    const held = { resume, rows };
    this.sealed = { last, since, base, lines, changes, held };
    return held;
  }

  stop(): void {
    this.closed = true;
    this.stopLive?.();
    if (this.timer) clearTimeout(this.timer);
    if (this.clock) clearInterval(this.clock);
    if (this.retry) clearTimeout(this.retry);
  }

  open(place: string): void {
    this.place = placeFromKey(place) || isRoomKey(place) ? place : "main";
    this.older.forget(this.place);
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.flush();
  }

  async send(body: string, re: number | null, imgs: readonly Picture[], at: string | null, line?: Line): Promise<number> {
    const landed = this.landed(line);
    if (landed) return landed.seq;
    const same = line ? { id: line.id, cid: line.id } : {};
    const names = this.roster.filter((m) => m.active && !m.unverified).map((m) => m.name);
    const named = [...body.matchAll(/(^|\s)@([A-Za-z0-9_.-]+)/g)].map((x) => x[2]!).filter((n) => names.includes(n) && n !== this.me);
    const replyTo = re === null ? undefined : this.messages.find((m) => m.seq === re);
    const key = at ?? this.place;
    if (isRoomKey(key)) {
      const room = this.state ? roomOfKey(this.state, this.me, key) : null;
      if (!room) throw new Error("that room isn't open to you here any more");
      const to = named.length ? named : replyTo && replyTo.from !== this.me ? [replyTo.from] : undefined;
      const { words, ...link } = this.state && room.members ? this.inside(this.state, room.id, body, re) : { words: body, ...(re !== null ? { re: [re] } : {}) };
      return this.sendWoken(words, { kind: "msg", room: room.id, ...(to ? { to } : {}), ...link, ...(imgs.length ? { imgs: [...imgs] } : {}), ...same });
    }
    const where = placeFromKey(key) ?? MAIN;
    if (where.kind === "dm") {
      if (!this.state) throw new Error("this channel is still loading");
      const root = rootOf(this.me, this.state.members);
      if (!where.with.includes(root)) throw new Error("this conversation is between two others: you can read along");
      return this.direct(where.with[0] === root ? where.with[1] : where.with[0], body, re, imgs, same, line && (line.to ?? null));
    }
    const to = named.length ? named : replyTo && replyTo.from !== this.me ? [replyTo.from] : undefined;
    return this.sendWoken(body, {
      kind: "msg",
      ...(to ? { to } : {}),
      ...(where.kind === "task" ? { task: where.task } : {}),
      ...(re !== null ? { re: [re] } : {}),
      ...(imgs.length ? { imgs: [...imgs] } : {}),
      ...same,
    });
  }

  private landed(line: Line | undefined): Message | undefined {
    if (!line) return undefined;
    const found = this.messages.find((m) => m.id === line.id && m.from === this.me);
    if (!found && Date.now() - line.at > RELAY_KNOWS_MS && !this.complete()) throw new Error("this channel is still loading");
    return found;
  }

  private async direct(name: string, body: string, re: number | null, imgs: readonly Picture[], same: Pick<SendOptions, "id" | "cid"> = {}, to?: Aim | null): Promise<number> {
    const more = { ...(imgs.length ? { imgs: [...imgs] } : {}), ...same };
    if (this.roomShown(name) === undefined) await this.gather(name);
    else if (to !== undefined && !this.listed) await this.refreshRoster();
    this.flush();
    if (to !== undefined) this.stillMeant(name, to);
    let room = this.roomShown(name);
    if (room === undefined) {
      room = await this.madeFor(name);
      this.flush();
      if (to !== undefined) this.stillMeant(name, to);
    }
    if (room === undefined || !this.state) return this.sendWoken(body, { kind: "msg", to: [name], dm: true, ...(re !== null ? { re: [re] } : {}), ...more });
    const { words, ...link } = this.inside(this.state, room, body, re);
    return this.sendWoken(words, { kind: "msg", room, ...link, ...more }, undefined, withRoomForTwo(this.state, room, this.me, name));
  }

  private stillMeant(name: string, to: Aim | null): void {
    if (!to || !this.state || !this.listed) throw this.notYet(name);
    if (!to.person) {
      if (!this.namesAgent(name)) throw this.notYet(name, "other");
      return;
    }
    const plan = dmPlan({ me: this.me, state: this.state, roster: this.verified() }, name, { aim: to });
    if (plan.kind === "hold" && (plan.why === "other" || plan.why === "left")) throw this.notYet(name, plan.why);
    if (this.roomShown(name) !== (plan.kind === "room" ? plan.room : undefined)) throw this.notYet(name, "other");
  }

  private verified(): Member[] {
    return this.roster.filter((m) => !m.unverified);
  }

  private notYet(name: string, waits: keyof typeof WAITS = "soon", why?: string): LaterError {
    return new LaterError(waits, this.state?.members.get(name)?.display ?? name, why);
  }

  private async madeFor(name: string): Promise<string | undefined> {
    if (this.namesAgent(name)) return undefined;
    const proven = this.provenRoom(name);
    if (proven !== undefined || !this.state) return proven;
    const plan = dmPlan({ me: this.me, state: this.state, roster: this.verified() }, name);
    if (plan.kind === "room") return plan.room;
    if (plan.kind !== "make") throw this.notYet(name, plan.kind === "hold" ? plan.why : "soon");
    try {
      return await this.keyring.call(this.code, "makeDm", plan.seat);
    } catch (e) {
      const why = downWhy(e);
      this.hooks.log(`a room for two wasn't made: ${why}`);
      throw this.notYet(name, "unmade", why);
    }
  }

  private roomShown(name: string): string | undefined {
    return this.state ? roomWithPerson(this.state, this.me, name) : undefined;
  }

  private async gather(name: string): Promise<void> {
    if (!this.listed) await this.refreshRoster();
    if (this.namesAgent(name)) return;
    const list = this.listing;
    if (this.later.size) await this.openLater();
    if (this.lost()) {
      await this.again();
      throw this.notYet(name);
    }
    if (!this.covered) await this.cover();
    if (list !== this.listing) throw this.notYet(name);
  }

  private namesAgent(name: string): boolean {
    const seats = this.roster.filter((m) => m.name === name && !m.unverified);
    if (!this.listed || !seats.length) throw this.notYet(name);
    return !seats.some(isPerson);
  }

  private provenRoom(name: string): string | undefined {
    if (this.namesAgent(name)) return undefined;
    this.flush();
    if (!this.complete()) throw this.notYet(name);
    return this.roomShown(name);
  }

  private complete(): boolean {
    return this.connection === "live" && this.synced && this.covered && !this.later.size && Math.max(this.last, this.upto) >= this.head;
  }

  private lost(): boolean {
    return [...this.later].some(([seq, row]) => row === null || seq <= (this.base?.n ?? 0));
  }

  private async again(): Promise<void> {
    if (this.connection !== "live" || !this.synced) return;
    this.synced = false;
    const head = await this.keyring.call(this.code, "head").catch(() => null);
    if (this.closed) return;
    this.stopLive?.();
    if (head !== null) {
      this.head = head;
      await this.fresh(head);
    }
    if (!this.closed) this.stopLive = this.keyring.follow(this.code, this.last, (ev) => this.on(ev));
  }

  private inside(state: ChannelState, room: string, body: string, re: number | null): { words: string; re?: number[] } {
    const answered = re === null ? undefined : this.messages.find((m) => m.seq === re);
    if (!answered) return { words: body };
    const at = roomOfMessage(state, answered);
    if (at === room && (state.placeOf.get(answered.seq) ?? MAIN).kind === "main") return { words: body, re: [answered.seq] };
    if (!openToAll(state, at) || state.deleted.has(answered.seq)) return { words: body };
    return { words: quotedAbove(preview(state.edits.get(answered.seq)?.body ?? answered.body), body) };
  }

  private async cover(): Promise<void> {
    const base = usableBase(await this.keyring.call(this.code, "snapshot").catch(() => null), this.since);
    if (!base || this.closed) return;
    this.base = base;
    this.covered = true;
    for (const seq of this.later.keys()) if (seq <= base.n) this.later.delete(seq);
    this.messages = this.messages.filter((m) => m.seq > base.n);
  }

  private async openLater(): Promise<void> {
    const from = this.base?.n ?? 0;
    const rows = [...this.later.values()].filter((r) => r !== null && r.seq > from);
    const opened = await this.keyring.openRows(this.code, rows).catch((): null[] => []);
    const now = opened.flatMap((m) => (m && !("unread" in m) ? [m] : []));
    if (this.closed) return;
    const failed = failedIn(opened);
    for (const seq of failed) this.later.delete(seq);
    this.cameFailed(failed);
    if (!now.length) return;
    for (const m of now) this.later.delete(m.seq);
    this.opens(now);
    this.messages = merged(this.messages, now);
    this.flush();
  }

  async placeOf(seq: number): Promise<string | null> {
    const until = Date.now() + PLACE_MS;
    while (!this.closed && Date.now() < until) {
      const { state } = this;
      const m = state?.trust.has(seq) ? this.messages.find((x) => x.seq === seq) : undefined;
      if (state && m) return messageSentTo(state, m, this.me) ? spotOf(state, this.me, m) : null;
      await new Promise((done) => setTimeout(done, PLACE_LOOK_MS));
    }
    return null;
  }

  async askReport(place: string): Promise<number | null> {
    const state = this.state;
    if (!state) throw new Error("this channel is still loading");
    const root = rootOf(this.me, state.members);
    const lead = state.lead;
    if (!lead || lead === this.me || lead === root) return null;
    const key = place === leadChatKey(state, this.me) ? "main" : place;
    const label = standLabel(state, this.me, key);
    const mine = (name: string) => name === this.me || rootOf(name, state.members) === root;
    const last = this.messages.findLast((m) => mine(m.from) && askedFor(m, lead) === label);
    if (last && Date.now() - (last.rts ?? last.ts) < STAND_AGAIN_MS) return last.seq;
    return this.direct(lead, standAsk(label), null, []);
  }

  async marks(local: Readonly<Record<string, number>>, write: boolean): Promise<Record<string, number>> {
    const state = this.state;
    if (!state) return {};
    const side = leadChatKey(state, this.me);
    const keys = ["main", ...(side ? [side] : []), ...roomKeysFor(state, this.me), ...personKeysFor(state, this.me).filter((k) => k !== side)];
    const mine = Object.fromEntries(
      keys.flatMap((k) => {
        const v = local[k];
        return v !== undefined && Number.isSafeInteger(v) && v > 0 ? [[k, v]] : [];
      }),
    );
    if (write && !Object.keys(mine).length) return {};
    const merged = await this.keyring.call(this.code, "syncMarks", mine, { write, make: this.since === 0 || this.base !== null, as: this.seat.pk });
    const before = this.late;
    this.late = settle(before, merged?.[READ_FLOOR] ?? 0);
    if (this.late !== before) this.schedule();
    return merged ? Object.fromEntries(keys.flatMap((k) => (merged[k] !== undefined ? [[k, merged[k]]] : []))) : {};
  }

  async react(seq: number, emoji: string | null): Promise<number> {
    const body = emoji ? `reacted ${emoji} to #${seq}` : `took back the reaction on #${seq}`;
    return this.keyring.call(this.code, "send", body, { kind: "event", ev: { op: "react", seq, emoji } });
  }

  async image(seq: number, index: number): Promise<string | null> {
    if (this.state?.deleted.has(seq)) return null;
    const img = (this.messages.find((m) => m.seq === seq) ?? this.older.line(seq))?.imgs?.[index];
    return img ? this.keyring.call(this.code, "image", img) : null;
  }

  async answer(seq: number, text: string, saidOpen: boolean, imgs: readonly Picture[] = [], line?: Line): Promise<number> {
    const landed = this.landed(line);
    if (landed) return landed.seq;
    const ask = this.messages.find((m) => m.seq === seq);
    if (!ask) throw new Error("that question isn't here any more");
    const { to, re } = answerAddress(ask, (s) => this.messages.find((m) => m.seq === s));
    return this.reply(text, { to, re, kind: "msg", pick: true, ...(imgs.length ? { imgs: [...imgs] } : {}), ...(line ? { id: line.id, cid: line.id } : {}) }, { ask, saidOpen, to: line?.to });
  }

  async answerStep(seq: number, reply: StepReply): Promise<number> {
    const ask = this.messages.find((m) => m.seq === seq);
    if (!ask?.step) throw new Error("that step isn't here any more");
    return this.reply(stepReplyText(reply), { to: [ask.from], re: [ask.seq], kind: "msg", side: true, stepReply: reply }, { ask, saidOpen: false });
  }

  private async reply(body: string, opts: SendOptions & { to: string[] }, answered: Answered): Promise<number> {
    if (!this.staysInRoom(answered.ask)) for (const name of opts.to) await this.gather(name);
    return this.sendWoken(body, opts, answered);
  }

  private staysInRoom(ask: Message): boolean {
    return !!this.state && !openToAll(this.state, roomOfMessage(this.state, ask));
  }

  private async sendWoken(body: string, opts: SendOptions, answered?: Answered, known?: WakeState): Promise<number> {
    const open = opts.room === undefined && (opts.dm || (answered && !this.staysInRoom(answered.ask)));
    for (const name of open ? (opts.to ?? []) : []) {
      const room = this.provenRoom(name);
      if (answered?.to && name === answered.ask.from) this.stillMeant(name, answered.to);
      if (answered ? room !== undefined && !answered.saidOpen : !this.namesAgent(name)) throw this.notYet(name);
    }
    const state = known ?? this.state;
    return this.keyring.call(this.code, "send", body, state ? { ...opts, wake: wakeList(state, this.me, opts) } : opts);
  }

  card(card: CardView): void {
    this.showings.card(card);
  }

  async approve(id: number, press: PressView): Promise<number> {
    const { state, task, on } = this.deciding(id, press);
    const digest = closedDigest(state, this.messages, task, { by: this.me });
    const { seq, outcome } = await this.decide(approveTask(task, on));
    outcome
      .then((refused) => (refused === null ? this.post(digest) : null))
      .catch((e: unknown) => this.hooks.log(`${taskId(id)} is approved, but its summary didn't go out: ${e instanceof Error ? e.message : String(e)}`));
    return this.confirmed(id, press.on, seq, outcome, "approved");
  }

  async sendBack(id: number, why: string, press: PressView): Promise<number> {
    const { task, on } = this.deciding(id, press);
    const { seq, outcome } = await this.decide(sendBackTask(task, why, on));
    return this.confirmed(id, press.on, seq, outcome, "rejected");
  }

  async allow(id: string, allow: boolean): Promise<number> {
    const m = this.messages.find((x) => x.seq === Number(id));
    if (!m || !this.state) throw new Error("that request is gone");
    const perm = permissionReply(m, allow, this.state);
    if (!perm) throw new Error("this one can only be answered in the terminal");
    return this.keyring.call(this.code, "send", allow ? ALLOW_ONCE : DENY, { to: [m.from], re: [m.seq], kind: "msg", side: true, perm });
  }

  async letIn(id: string): Promise<void> {
    if (!this.isOwner) throw new Error("only the channel's owner lets people in");
    const person = this.hooks.person();
    const req = this.requests.find((r) => r.id === id);
    if (!req) throw new Error("that join request isn't waiting any more");
    if (req.pin) throw new Error(`${req.display || req.name} was invited with a personality: let them in on your computer`);
    try {
      await this.keyring.call(this.code, "approve", req, {}, person ? { person } : undefined);
    } finally {
      await Promise.all([this.refreshRequests(), this.refreshRoster()]);
    }
  }

  async turnAway(id: string): Promise<void> {
    if (!this.isOwner) throw new Error("only the channel's owner answers join requests");
    const req = this.requests.find((r) => r.id === id);
    if (!req) throw new Error("that join request isn't waiting any more");
    try {
      await this.keyring.call(this.code, "deny", req.id);
    } finally {
      await this.refreshRequests();
    }
  }

  async approveSpec(ask: number, v: number): Promise<number> {
    const spec = this.state?.specs.get(ask);
    if (!spec) throw new Error(`#${ask} has no spec`);
    if (spec.v !== v) throw new Error("the spec changed while you read it: read it again, then approve");
    return this.keyring.call(this.code, "send", `approved the spec of #${ask}`, { kind: "event", ev: { op: "spec.approve", ask, v } });
  }

  private async refreshRequests(): Promise<void> {
    if (!this.isOwner) return;
    const person = this.hooks.person();
    try {
      this.requests = await this.keyring.call(this.code, "requests", person ? { person } : {});
      this.schedule();
    } catch {
      // A failed look at join requests keeps the last list: the next Request or Open event asks again.
    }
  }

  private outcome(seq: number): Promise<string | null> {
    return new Promise((done) => {
      this.unfolded.set(seq, done);
      this.schedule();
    });
  }

  private settle(state: ChannelState): void {
    for (const [seq, done] of this.unfolded) {
      if (!state.trust.has(seq)) continue;
      this.unfolded.delete(seq);
      done(state.rejected.get(seq) ?? null);
    }
  }

  private deciding(id: number, press: PressView) {
    const { state } = this;
    if (!state) throw new Error("this channel hasn't loaded yet");
    const task = state.tasks.get(id);
    if (!task) throw this.showings.gone(id);
    return { state, task, on: this.showings.check(state, task, press) };
  }

  private async decide(decision: TaskSend): Promise<{ seq: number; outcome: Promise<string | null> }> {
    const seq = await this.post(decision);
    return { seq, outcome: this.outcome(seq) };
  }

  private async confirmed(task: number, on: ShownView, seq: number, outcome: Promise<string | null>, verdict: UnsureView["verdict"]): Promise<number> {
    const refused = await within(outcome, this.hooks.confirmMs ?? CONFIRM_MS, () => new SentError({ task, verdict, outcome: "late" }));
    if (refused === null) return seq;
    const e = (this.state && this.showings.refusal(this.state, task, on)) ?? new SentError({ task, verdict, outcome: "refused" }, refused);
    this.hooks.log(e.message);
    throw e;
  }

  private post({ body, opts }: TaskSend): Promise<number> {
    return this.keyring.call(this.code, "send", body, opts);
  }

  private async refreshRoster(): Promise<void> {
    const mine = ++this.listing;
    this.listed = false;
    try {
      const roster = await this.keyring.call(this.code, "members");
      if (mine !== this.listing) return;
      this.roster = roster;
      this.listed = true;
      this.schedule();
    } catch (e) {
      this.fail(e);
    }
  }

  private async refreshInfo(): Promise<void> {
    const [title, guard, rooms, icon] = await Promise.all([
      this.keyring.call(this.code, "title").catch(() => null),
      this.keyring.call(this.code, "guard").catch(() => null),
      this.keyring.call(this.code, "rooms").catch(() => null),
      this.keyring.call(this.code, "icon").catch(() => null),
    ]);
    if (title) this.title = title;
    this.icon = icon;
    this.guard = guard;
    this.rooms = rooms;
    this.schedule();
  }

  private kick(): void {
    if (!this.isOwner || this.closed) return;
    if (this.tending) {
      this.tendAgain = true;
      return;
    }
    this.tendedAt = Date.now();
    this.tending = this.tend()
      .catch(() => {})
      .finally(() => {
        this.tending = null;
        if (!this.tendAgain) return;
        this.tendAgain = false;
        this.kick();
      });
  }

  private async tend(): Promise<void> {
    const person = this.hooks.person();
    if (!person) return;
    const api = {
      autoApprove: (p: string) => this.keyring.call(this.code, "autoApprove", p, []),
      requests: (o: { person: string }) => this.keyring.call(this.code, "requests", o),
    };
    await tendOwned(person, api, { title: this.title, ping: (title, body) => this.hooks.log(`${title}: ${body}`), told: this.told });
  }

  private fail(e: unknown): void {
    if (e instanceof ChannelGone) {
      this.gone = e.why;
      this.hooks.lost(this.code);
    } else this.error = e instanceof Error ? e.message : String(e);
    this.schedule();
  }

  private on(ev: FollowEvent): void {
    switch (ev._tag) {
      case "Open":
        this.connection = "live";
        this.synced = false;
        this.error = null;
        if (ev.kind !== "page") void this.refreshRoster();
        void this.refreshRequests();
        void this.keyring.presence(this.code, { client: "probe", query: true }).catch(() => {});
        this.kick();
        break;
      case "Request":
        this.kick();
        void this.refreshRequests();
        return;
      case "Message":
        if (ev.message.sigOk && ev.message.kind === "event" && ev.message.ev?.op === "devices") {
          for (const links of [ev.message.ev.links, ...(ev.message.ev.branches ?? [])]) this.hooks.devices(links);
        }
        this.failed.delete(ev.message.seq);
        this.messages = merged(this.messages, [ev.message]);
        this.opens([ev.message]);
        if (this.later.size) void this.openLater();
        this.took(ev.message.seq, ev.row);
        this.head = Math.max(this.head, ev.message.seq);
        break;
      case "Unread":
        this.took(ev.seq, ev.row);
        if (ev.failed) this.cameFailed([ev.seq]);
        else if (ev.later && ev.seq > (this.base?.n ?? 0)) {
          this.later.set(ev.seq, ev.row);
          this.late = lock(this.late, [ev.seq]);
          this.schedule();
        }
        return;
      case "Synced":
        this.synced = true;
        this.upto = Math.max(this.upto, ev.head);
        return;
      case "Head":
        this.head = Math.max(this.head, ev.seq);
        break;
      case "Presence":
        this.heard = hear(this.heard, ev.presence, Date.now());
        break;
      case "Roster":
        void this.refreshRoster();
        void this.refreshRequests();
        this.kick();
        break;
      case "Info":
        void this.refreshInfo();
        break;
      case "Down":
        this.synced = false;
        this.connection = "reconnecting";
        break;
      case "Failed":
        if (ev.error.kind === "gone") {
          this.gone = ev.error.why;
          this.hooks.lost(this.code);
        } else {
          this.synced = false;
          this.connection = "reconnecting";
          this.error = errorText(ev.error);
        }
        break;
      default:
        return;
    }
    this.schedule();
  }

  private opens(messages: readonly Message[]): void {
    this.late = open(
      this.late,
      messages.map((m) => m.seq),
    );
  }

  async earlier(place: string, before: number): Promise<OlderView> {
    if (!Number.isSafeInteger(before) || before < 1) throw new Error("that isn't a place in this conversation");
    if (!this.covered) await this.cover();
    const state = this.settled();
    if (!this.covered || this.closed) throw new Error("this channel is still loading");
    if (!placeFromKey(place) && !roomOfKey(state, this.me, place)) throw new Error("that room isn't open to you here any more");
    return this.older.read(place, before);
  }

  read(place: string): void {
    const { state, late } = this;
    if (!state) return;
    this.late = read(late, new Set(this.messages.flatMap((m) => (this.lateShown.has(m.seq) && spotOf(state, this.me, m) === place ? [m.seq] : []))));
    if (this.late !== late) this.schedule();
  }

  private took(seq: number, row: CachedRow | null): void {
    if (!Number.isSafeInteger(seq) || seq <= 0) return;
    if (row?.seq === seq) this.rows.set(seq, row);
    else this.rows.delete(seq);
    this.first = Math.min(this.first, seq);
    this.last = Math.max(this.last, seq);
  }

  private cameFailed(seqs: readonly number[]): void {
    const all = [...this.failed, ...seqs];
    this.failed = newestFailed(all, this.base);
    for (const seq of all) if (!this.failed.has(seq)) this.rows.delete(seq);
  }

  private schedule(): void {
    if (this.timer || this.closed) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, EMIT_MS);
  }

  private flush(): ChannelState {
    const now = Date.now();
    const admitted = this.roster.filter((m) => !m.unverified);
    const roster = foldRoster(admitted);
    const next = trimmed(this.messages, roster, now, this.rooms, this.guard, this.base, KEEP, undefined, this.failed);
    if (next) {
      this.base = baseWithoutOldWords(next, fold(this.messages, roster, now, this.rooms, this.guard, this.base));
      this.older.leaves(this.messages.filter((m) => m.seq <= next.n));
      this.messages = this.messages.filter((m) => m.seq > next.n);
      this.first = Math.max(this.first, next.n + 1);
    }
    this.cameFailed([]);
    this.late = drop(this.late, this.base?.n ?? 0);
    this.lateShown = new Set(this.late.opened);
    const floor = this.messages.at(-(this.failed.size || this.later.size ? 2 * WINDOW : WINDOW) - 1)?.seq;
    if (floor !== undefined) for (const seq of this.rows.keys()) if (seq <= floor) this.rows.delete(seq);
    const state = fold(this.messages, roster, now, this.rooms, this.guard, this.base);
    this.state = state;
    this.settle(state);
    const keyOf = new Map(admitted.filter((m) => m.active).map((m) => [m.name, m.pk]));
    this.view = roomView({
      code: this.code,
      title: this.title,
      icon: this.icon,
      me: this.me,
      isOwner: this.isOwner,
      connection: this.connection,
      gone: this.gone,
      error: this.error,
      head: this.head,
      first: this.head === 0 ? 1 : this.first,
      messages: this.messages,
      state,
      online: onlineByName(this.heard, keyOf, now),
      place: this.place,
      late: this.lateShown,
      needs: this.hooks.needs?.(state, this.messages, this.me, this.isOwner, this.requests, admitted, now) ?? [],
      told: this.toldChanges,
    });
    for (const { seq, deleted } of this.view.changed) this.toldChanges.set(seq, deleted ? DELETION : (state.edits.get(seq)?.seq ?? DELETION));
    this.hooks.emit(this.view);
    if (!this.lateKnown || this.late === this.lateTold) return state;
    this.lateTold = this.late;
    this.hooks.late?.(this.late);
    return state;
  }
}
