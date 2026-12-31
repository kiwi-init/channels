import { batch, computed, effect, signal, untracked, type ReadonlySignal, type Signal } from "@preact/signals-core";

import { wakeList } from "@kiwi/core/phone-wake.ts";
import type { CachedRow } from "@kiwi/core/cache-row.ts";
import { ChannelGone } from "@kiwi/core/client/relay-errors.ts";
import type { HumanSession, RoomsSetting, SendOptions } from "@kiwi/core/client.ts";
import type { JoinRequest, Member } from "@kiwi/core/membership.ts";
import type { GithubChore, GithubHealth } from "@kiwi/core/github-health.ts";
import { leftUnsaid } from "@kiwi/core/left-unsaid.ts";
import { SNAPSHOT_TOO_LARGE, type Message } from "@kiwi/core/protocol.ts";
import { fold, nextExpiry, type ChannelState, type FoldBase, type GuardFloor, type Roster } from "@kiwi/core/state.ts";
import type { Folded } from "@kiwi/core/state/fold-on.ts";
import { errorOf, linkOf, watches, type ChannelLink, type FollowEvent } from "./channel-ops.ts";
import type { Reach } from "./history-fill.ts";
import { readerOf } from "./reader.ts";
import { noteOpened, noteUnopened } from "./unopened.ts";
import { planCached, reopenCached, readKept, rememberKept, rememberRow, rememberRows } from "./history.ts";
import { markOnce } from "./marks.ts";
import { ICON_LIVE } from "./icon-event.ts";
import { addMarks, type Marks } from "@kiwi/core/receipts.ts";
import { noteSignInGone } from "./session.ts";
import { nextSnapshotTry } from "./snapshot-plan.ts";
import { untilOpen } from "./until-open.ts";
import type { Watches } from "./watch.ts";
import { subscribeTick, tickOf } from "./clock.ts";
import { noteAgentWorked } from "./recent.ts";
import { forgetChannel, keptWhenLost, loadMember, renameChannel, type StoredMember } from "./store.ts";
import { asleepNames, hear, onlineByName, sharedOnline, type Online } from "./online.ts";
import { checkpointAskFor } from "@kiwi/core/state/checkpoint-asks.ts";
import { CHECKPOINT_WINDOW_MS } from "@kiwi/core/checkpoint-schedule.ts";
import { newestFailed, trimmed } from "./trim.ts";
import { foldRoster } from "./fold-roster.ts";
import { addedDocLines, asKept, toKept, withDocLines, type DocLine, type DocLines } from "./kept.ts";
import { handOver, onceEach, openChannel, warmUp } from "./open.ts";
import type { Scrollback } from "./back.ts";
import { dropWarm, foldedFor, keepWarm, LEAN, leanLoaded, leanNow, LIGHT, warmOf, type Warm } from "./warm.ts";

let images: typeof import("./image-bytes.ts") | null = null;
let foldOn: typeof import("@kiwi/core/state/fold-on.ts") | null = null;
export const foldOnLoaded = import("@kiwi/core/state/fold-on.ts")
  .then((m) => void (foldOn = m))
  .catch(() => {
    // without the incremental fold, each change folds in full: slower, but the same state
  });
void import("./image-bytes.ts").then((m) => (images = m)).catch(() => {});
const holdAll = (messages: Message[]): Message[] => (images ? images.holdAll(messages) : messages);
const holdImages = (m: Message): Message => (images ? images.holdImages(m) : m);

export const REACH = 2_000;
export const WINDOW = 400;
export const PAGE = 200;
export const OLDER_PER_CLICK = 5_000;
const OLDER_GAP_MS = 250;
const KEEP_DELAY_MS = 3_000;
const CLOCK_MS = 15_000;
const LONGEST_WAIT_MS = 24 * 3_600_000;
const GITHUB_SYNC_MS = 6 * 3_600_000;
const OLDER_APP = /no such call/;

type Connection = "connecting" | "live" | "reconnecting";

export interface OlderHistory {
  reach(): Promise<Reach>;
  fetch(got?: (asked: number) => void): Promise<Reach>;
  more(): Promise<boolean>;
  to(seq: number): Promise<boolean>;
  keep(key: string, seq: number | null): void;
}

export const APP_BEACON_MS = 60_000;
const ANSWER_GAP_MS = 500;
export const PRESENCE_SETTLE_MS = 3_000;
export const PRESENCE_MISSING_MS = 7_000;
const CHECKPOINT_RETRY_MS = 250;
const ROSTER_RETRY_MS = 5_000;
export interface ChannelHandle {
  ch: ChannelLink;
  connection: Connection;
  gone: "removed" | "closed" | null;
  messages: Message[];
  reach: Message[];
  roster: Member[];
  rosterIn: boolean;
  state: ChannelState;
  savedPlaces: FoldBase["olderPlaces"];
  online: Map<string, Online>;
  asleep: readonly string[];
  answered: boolean;
  isOwner: boolean;
  requests: JoinRequest[];
  send: (body: string, opts: SendOptions) => Promise<number>;
  refreshRequests: () => Promise<void>;
  refreshRoster: () => Promise<void>;
  head: number;
  marks: Marks;
  pkOf: (name: string) => string | undefined;
  foldFrom: (messages: Message[], base: FoldBase | null) => ChannelState;
  snapshotTooBig: boolean;
  github: GithubHealth | null;
  ready: boolean;
  caughtUp: boolean;
  arrived: boolean;
  /** This connection's backlog is folded in and its member list was read again. False from the moment a connection opens or drops. */
  synced: boolean;
  older: OlderHistory;
  docLines: DocLines;
  keepDocLines: (thread: string, lines: readonly DocLine[], how?: "replace" | "add") => void;
}

export interface ChannelStoreDeps {
  link: ChannelLink;
  lend: Watches["lend"];
}

const on = <T>(dep: ReadonlySignal<T>, run: (value: T) => void | (() => void)): (() => void) =>
  effect(() => {
    const value = dep.value;
    return untracked(() => run(value));
  });

interface Live {
  folded: Folded;
  messages: readonly Message[];
  roster: Roster;
  rooms: RoomsSetting | null;
  guard: GuardFloor | null;
  base: FoldBase | null;
}

const grew = (was: readonly Message[], now: readonly Message[]): boolean => now.length >= was.length && was.every((m, i) => now[i] === m);

const merged = (prev: Message[], more: Message[]) => {
  const seen = new Set(prev.map((p) => p.seq));
  return [...prev, ...more.filter((m) => !seen.has(m.seq))].sort((a, b) => a.seq - b.seq);
};

interface Turn {
  current: () => boolean;
  take: () => boolean;
}

const newest = (opening: () => number | null): (() => Turn) => {
  let asked = 0;
  let shown = 0;
  return () => {
    const mine = ++asked;
    const from = opening();
    const current = () => from !== null && opening() === from && mine >= shown;
    return {
      current,
      take: () => {
        if (!current()) return false;
        shown = mine;
        return true;
      },
    };
  };
};

export class ChannelStore {
  readonly ch: ChannelLink;
  readonly handle: ReadonlySignal<ChannelHandle>;
  private readonly code: string;
  private readonly human: HumanSession | null | undefined;
  private readonly lend: Watches["lend"];
  private readonly was: Warm | undefined;
  private warmAs: "full" | "light";
  private readonly keep: number;

  private readonly connection = signal<Connection>("connecting");
  private readonly ready: Signal<boolean>;
  private readonly start = signal<{ head: number; whole: boolean } | null>(null);
  private readonly gone = signal<"removed" | "closed" | null>(null);
  private readonly messages: Signal<Message[]>;
  private readonly reach: Signal<Message[]>;
  private readonly back = signal<Message[]>([]);
  private readonly shown: ReadonlySignal<Message[]>;
  private readonly unread: Signal<number[]>;
  private failed: Set<number>;
  private readonly roster: Signal<Member[]>;
  private readonly rosterIn = signal(false);
  private readonly rosterDue: ReadonlySignal<boolean>;
  private readonly rosterFresh = signal(false);
  private readonly replayed = signal(false);
  private readonly allSent = signal(false);
  private readonly online = signal<ReadonlyMap<string, Online>>(new Map());
  private readonly answered = signal(false);
  private readonly marks: Signal<Marks>;
  private readonly requests: Signal<JoinRequest[]>;
  private readonly now = signal(tickOf(Date.now(), CLOCK_MS));
  private readonly expired = signal(0);
  private readonly infoAt = signal(0);
  private readonly guardFloor: Signal<GuardFloor | null>;
  private readonly roomsFloor: Signal<RoomsSetting | null>;
  private readonly base: Signal<FoldBase | null>;
  private readonly snapshotTooBig = signal(false);

  private readonly rosterForFold: ReadonlySignal<Roster>;
  private readonly keyOf: ReadonlySignal<Map<string, string>>;
  private readonly state: ReadonlySignal<ChannelState>;
  private readonly caughtUp: ReadonlySignal<boolean>;
  private readonly arrived: ReadonlySignal<boolean>;
  private readonly partial: ReadonlySignal<boolean>;
  private readonly head: ReadonlySignal<number>;
  private readonly trimDue: ReadonlySignal<number>;
  private readonly reconcileDue: ReadonlySignal<string>;

  private syncing = false;
  private syncAgain = false;
  private readonly checksDue: ReadonlySignal<string>;
  private readonly rulesDue: ReadonlySignal<string>;

  private guardIn = false;
  private roomsIn = false;
  private closed = false;
  private opens = 0;
  private readonly opening = (): number | null => (this.closed ? null : this.opens);
  private readonly askRequests = newest(this.opening);
  private readonly askTitle = newest(this.opening);
  private readonly askGuard = newest(this.opening);
  private readonly askRooms = newest(this.opening);
  private rosterLoad: Promise<boolean> | null = null;
  private rosterAgain: Promise<boolean> | null = null;
  private snapshotNext = nextSnapshotTry(0, 0);
  private snapshotBusy = false;
  private checksBusy = false;
  private checksAgain = false;
  private docsBusy = false;
  private docsNext = 0;
  private reconciling = false;
  private reconcileAgain = false;
  private rulesBusy = false;
  private fetchOlder: OlderHistory["fetch"] | null = null;
  private scroll: Promise<Scrollback> | null = null;
  private readonly githubSynced = new Map<string, number>();
  private readonly githubHealth = signal<GithubHealth>({ status: null, errors: [], syncing: null });
  private readonly docLines = signal<DocLines>({});
  private readonly openedLines = signal<DocLines>({});
  private readonly replaced = new Set<string>();

  constructor(member: StoredMember, human?: HumanSession | null, deps?: ChannelStoreDeps, light = false) {
    this.ch = deps?.link ?? linkOf(member);
    this.lend = deps?.lend ?? ((code) => watches().lend(code));
    this.code = member.code;
    this.human = human;
    this.warmAs = light ? "light" : "full";
    this.keep = light ? LIGHT : WINDOW;
    const was = warmOf(member.code);
    this.was = was;
    this.ready = signal(!!was);
    this.messages = signal(was?.messages ?? []);
    this.reach = signal(was?.reach ?? []);
    this.shown = computed(() => {
      const back = this.back.value;
      const messages = this.messages.value;
      return back.length ? [...back, ...messages] : messages;
    });
    this.unread = signal(was?.unread ?? []);
    this.failed = new Set(was?.failed);
    this.roster = signal(was?.roster ?? []);
    this.marks = signal(was?.marks ?? new Map());
    this.requests = signal(was?.requests ?? []);
    this.guardFloor = signal(was?.guardFloor ?? null);
    this.roomsFloor = signal(was?.roomsFloor ?? null);
    this.base = signal(was?.base ?? null);

    this.rosterDue = computed(() => this.connection.value === "live" && !this.rosterIn.value && !this.gone.value);
    const admitted = computed(() => this.roster.value.filter((m) => !m.unverified));
    this.keyOf = computed(() => new Map(admitted.value.filter((r) => r.active).map((r) => [r.name, r.pk])));
    this.rosterForFold = computed(() => foldRoster(admitted.value));
    let held = foldedFor(was, Date.now());
    let cursor: Live | null = null;
    this.state = computed(() => {
      const refolds = this.expired.value;
      const [messages, roster, rooms, guard, base] = [this.messages.value, this.roster.value, this.roomsFloor.value, this.guardFloor.value, this.base.value];
      if (held && refolds === 0 && held.messages === messages && held.roster === roster && held.roomsFloor === rooms && held.guardFloor === guard && held.base === base) return held.state;
      held = null;
      const people = this.rosterForFold.value;
      const now = Date.now();
      if (cursor && cursor.roster === people && cursor.rooms === rooms && cursor.guard === guard && cursor.base === base && grew(cursor.messages, messages)) {
        const next = cursor.folded.next(messages.slice(cursor.messages.length), now);
        if (next) {
          cursor.messages = messages;
          return next;
        }
      }
      if (!foldOn) return fold(messages, people, now, rooms, guard, base);
      const next = foldOn.folded(messages, people, now, rooms, guard, base);
      cursor = { folded: next, messages, roster: people, rooms, guard, base };
      return next.state;
    });
    this.caughtUp = computed(() => {
      const start = this.start.value;
      return !!start?.whole && (this.messages.value.at(-1)?.seq ?? 0) >= start.head;
    });
    this.arrived = computed(() => {
      const start = this.start.value;
      return this.caughtUp.value || (!!start?.whole && (this.allSent.value || Math.max(0, ...this.unread.value) >= start.head));
    });
    this.partial = computed(() => {
      const start = this.start.value;
      return start ? !start.whole : !!was?.partial;
    });
    this.head = computed(() => this.state.value.head);
    this.trimDue = computed(() => (this.start.value ? this.messages.value.length : -1));
    const scopesKey = computed(() => [...this.state.value.members.values()].map((m) => `${m.pk}:${m.scopes.join(",")}`).join("|"));
    const bitsKey = computed(() => this.roster.value.map((m) => `${m.pk}:${m.readOnly ? 0 : 1}`).join("|"));
    const repoList = computed(() => this.state.value.repos.join(","));
    const goneKey = computed(() => [...this.state.value.gone.keys()].sort().join(","));
    const nickKey = computed(() => [...this.state.value.nicknames].map(([pk, n]) => `${pk}:${n.seq}`).join(","));
    this.reconcileDue = computed(() => `${scopesKey.value}\n${bitsKey.value}\n${goneKey.value}\n${nickKey.value}\n${this.caughtUp.value}`);
    this.checksDue = computed(() => `${this.head.value}\n${this.caughtUp.value}`);
    this.rulesDue = computed(() => `${this.caughtUp.value}\n${repoList.value}`);
    const pkOf = computed(() => {
      const keys = this.keyOf.value;
      return (name: string) => keys.get(name);
    });
    const foldFrom = computed(() => {
      const roster = this.rosterForFold.value;
      const rooms = this.roomsFloor.value;
      const guard = this.guardFloor.value;
      return (all: Message[], from: FoldBase | null) => fold(all, roster, Date.now(), rooms, guard, from);
    });
    let shownOnline = new Map<string, Online>();
    const live = computed(() => (shownOnline = sharedOnline(shownOnline, onlineByName(this.online.value, this.keyOf.value, this.now.value))));
    let shownAsleep: readonly string[] = [];
    const asleep = computed(() => {
      const next = asleepNames(this.online.value, this.keyOf.value, this.now.value);
      return next.join("\n") === shownAsleep.join("\n") ? shownAsleep : (shownAsleep = next);
    });
    this.handle = computed(() => ({
      ch: this.ch,
      connection: this.connection.value,
      gone: this.gone.value,
      messages: this.shown.value,
      reach: this.reach.value,
      roster: this.roster.value,
      rosterIn: this.rosterIn.value,
      state: this.state.value,
      savedPlaces: this.base.value?.olderPlaces,
      online: live.value,
      asleep: asleep.value,
      answered: this.connection.value === "live" && this.answered.value,
      isOwner: this.ch.isOwner,
      requests: this.requests.value,
      send: this.send,
      refreshRequests: this.refreshRequests,
      refreshRoster: this.refreshRoster,
      head: this.start.value?.head ?? 0,
      marks: this.marks.value,
      pkOf: pkOf.value,
      foldFrom: foldFrom.value,
      snapshotTooBig: this.snapshotTooBig.value,
      github: this.ch.isOwner ? this.githubHealth.value : null,
      ready: this.ready.value,
      caughtUp: this.caughtUp.value,
      arrived: this.arrived.value,
      synced: this.connection.value === "live" && this.replayed.value && this.rosterFresh.value && this.rosterIn.value,
      older: this.older,
      docLines: this.openedLines.value,
      keepDocLines: this.keepDocLines,
    }));
  }

  subscribe = (onChange: () => void): (() => void) => {
    let first = true;
    return on(this.handle, () => {
      if (first) first = false;
      else onChange();
    });
  };

  snapshot = (): ChannelHandle => this.handle.value;

  keepDocLines = (thread: string, lines: readonly DocLine[], how: "replace" | "add" = "replace"): void => {
    const now = this.docLines.peek();
    if (how === "replace") this.replaced.add(thread);
    const next = withDocLines(now, thread, how === "add" ? addedDocLines(now[thread], lines) : lines);
    if (next !== now) this.docLines.value = next;
  };

  serve(as: "full" | "light"): void {
    this.warmAs = as;
  }

  readonly older: OlderHistory = {
    reach: () => import("./history-fill.ts").then((f) => f.reach(this.ch.roomId, this.ch.pk)),
    fetch: (got) => (this.fetchOlder ? this.fetchOlder(got) : Promise.reject(new Error("open the channel first"))),
    more: () => this.scrollback().then((s) => s.more()),
    to: (seq) => this.scrollback().then((s) => s.to(seq)),
    keep: (key, seq) => void this.scrollback().then((s) => s.keep(key, seq)),
  };

  private scrollback(): Promise<Scrollback> {
    return (this.scroll ??= import("./back.ts").then((b) => new b.Scrollback({ ch: this.ch, back: this.back, shown: this.shown, messages: this.messages, gone: this.gone, page: PAGE, reach: REACH })));
  }

  private wakeFor(opts: SendOptions): string[] {
    const state = this.state.value;
    const me = [...state.members.values()].find((m) => m.pk === this.ch.pk)?.name;
    return me ? wakeList(state, me, opts) : [];
  }

  send = (body: string, opts: SendOptions): Promise<number> =>
    this.ch.send(body, { ...opts, wake: opts.wake ?? this.wakeFor(opts) }).catch((err: unknown) => {
      if (this.onGone(err)) throw new Error("you no longer have access to this channel", { cause: err });
      throw err;
    });

  private answerCheckpoint = async (occurrence: string): Promise<void> => {
    const online = onlineByName(this.online.peek(), this.keyOf.peek(), Date.now());
    const body = checkpointAskFor(this.state.peek(), (name) => online.get(name)?.reach === "running");
    if (!body) return;
    const asked = body.asks.map((a) => a.agent);
    try {
      await this.send(asked.length ? `daily checkpoint request: ${asked.join(", ")}` : "daily checkpoint request: no agent with open work is running", {
        kind: "event",
        ev: { op: "checkpoint.ask", ...body, occurrence },
        ...(asked.length ? { to: asked } : {}),
        occurrence,
      });
    } catch {
      // Another client answered this occurrence first, or the relay was out of reach: the relay keeps one request per occurrence.
    }
  };

  refreshRoster = async (): Promise<void> => void (await this.readRoster());

  private async readRoster(): Promise<boolean> {
    const from = this.opening();
    if (!(await this.loadRoster())) return false;
    if (!this.ch.isOwner || from === null || this.opening() !== from) return true;
    try {
      if (await this.ch.rotateIfDue()) await this.loadRoster();
    } catch (err) {
      if (this.opening() === from) this.onGone(err);
    }
    return true;
  }

  refreshRequests = async (): Promise<void> => {
    if (!this.ch.isOwner) return;
    const turn = this.askRequests();
    try {
      const lead = this.state.value.lead;
      const leadPk = lead ? this.roster.value.find((m) => m.active && m.name === lead)?.pk : undefined;
      const requests = await this.ch.requests(leadPk ? { inviters: [leadPk] } : {});
      if (turn.take()) this.requests.value = requests;
    } catch (err) {
      if (turn.current()) this.onGone(err);
    }
  };

  open(): () => void {
    this.closed = false;
    this.opens++;
    const stops = [
      effect(() => this.keepWarm()),
      effect(() => this.keepSealed()),
      on(this.infoAt, () => void this.readInfo()),
      this.follow(),
      on(this.trimDue, (due) => (due < 0 ? undefined : this.trimSoon())),
      on(this.rosterDue, (due) => (due ? this.retryRoster() : undefined)),
      on(this.reconcileDue, () => this.reconcile()),
      on(this.checksDue, () => this.syncSettings()),
      on(this.head, (head) => this.snapshotIfDue(head)),
      on(this.checksDue, () => this.postReviewChecks()),
      on(this.checksDue, () => this.tendDocs()),
      this.every(60_000, () => this.drainGithub()),
      this.every(60_000, () => this.sayWhoLeft()),
      on(this.caughtUp, () => this.sayWhoLeft()),
      this.every(60_000, () => this.postReviewChecks()),
      on(this.rulesDue, () => this.githubRules()),
      on(this.state, (state) => this.foldAtNextExpiry(state)),
      this.presenceClock(),
    ];
    return () => {
      this.closed = true;
      for (const stop of stops) stop();
    };
  }

  private foldAtNextExpiry(state: ChannelState): (() => void) | undefined {
    const at = nextExpiry(state, Date.now());
    if (at === null) return;
    const t = setTimeout(() => this.expired.value++, Math.min(at - Date.now(), LONGEST_WAIT_MS));
    return () => clearTimeout(t);
  }

  private presenceClock(): () => void {
    const tick = () => {
      if (typeof document !== "undefined" && document.hidden) return;
      this.now.value = tickOf(Date.now(), CLOCK_MS);
    };
    const stop = subscribeTick(CLOCK_MS, tick);
    if (typeof document === "undefined") return stop;
    document.addEventListener("visibilitychange", tick);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", tick);
    };
  }

  private onGone(err: unknown): boolean {
    noteSignInGone(err);
    if (!(err instanceof ChannelGone)) return false;
    if (!keptWhenLost(this.code, err.why)) void forgetChannel(this.code);
    this.gone.value = err.why;
    return true;
  }

  private takeRoster(next: Member[]): void {
    if (JSON.stringify(next) !== JSON.stringify(this.roster.peek())) this.roster.value = next;
  }

  private retryRoster(): () => void {
    let stopped = false;
    void untilOpen(
      async () => {
        if (!(await this.loadRoster())) throw new Error("the roster didn't load");
      },
      () => {},
      () => stopped,
    ).catch(() => {
      // Stopped: the roster came in another way, the connection dropped, or the channel closed.
    });
    return () => {
      stopped = true;
    };
  }

  private loadRoster(): Promise<boolean> {
    if (this.rosterLoad)
      return (this.rosterAgain ??= this.rosterLoad.then(() => {
        this.rosterAgain = null;
        return this.loadRoster();
      }));
    const load = this.askRoster();
    this.rosterLoad = load;
    void load.then(() => (this.rosterLoad = null));
    return load;
  }

  private async askRoster(): Promise<boolean> {
    const from = this.opening();
    if (from === null) return false;
    try {
      const next = await this.ch.members();
      if (this.opening() !== from) return false;
      this.takeRoster(next);
      this.rosterIn.value = true;
      return true;
    } catch (err) {
      if (this.opening() === from) this.onGone(err);
      return false;
    }
  }

  private keepWarm(): void {
    if (this.gone.value) return dropWarm(this.code);
    if (!this.ready.value) return;
    const state = this.state.value;
    const [messages, roster, guardFloor, roomsFloor, base] = [this.messages.value, this.roster.value, this.guardFloor.value, this.roomsFloor.value, this.base.value];
    keepWarm(
      this.code,
      {
        messages,
        reach: this.reach.value,
        unread: this.unread.value,
        failed: [...this.failed],
        roster,
        requests: this.requests.value,
        marks: this.marks.value,
        guardFloor,
        roomsFloor,
        base,
        partial: this.partial.value,
        folded: { state, messages, roster, guardFloor, roomsFloor, base, until: nextExpiry(state, Date.now()) },
      },
      this.warmAs,
    );
  }

  private keepSealed(): (() => void) | undefined {
    if (!this.start.value || this.gone.value) return;
    const kept = toKept({
      roster: this.roster.value,
      base: this.partial.value ? null : this.base.value,
      guardFloor: this.guardFloor.value,
      roomsFloor: this.roomsFloor.value,
      docLines: this.docLines.value,
    });
    const t = setTimeout(() => {
      void this.ch
        .keep(kept)
        .then((sealed) => (sealed ? rememberKept(this.ch.roomId, this.ch.pk, sealed) : undefined))
        .catch(() => {});
    }, KEEP_DELAY_MS);
    return () => clearTimeout(t);
  }

  private async readInfo(): Promise<void> {
    const [titleTurn, guardTurn, roomsTurn] = [this.askTitle(), this.askGuard(), this.askRooms()];
    void this.ch
      .title()
      .then((name) => {
        if (!titleTurn.take()) return;
        const stored = loadMember(this.code);
        if (name && stored && stored.name !== name) void renameChannel(this.code, name);
      })
      .catch(() => {});
    const guard = this.ch.guard().then(
      (g) => {
        if (!guardTurn.take()) return;
        this.guardIn = true;
        this.guardFloor.value = g;
      },
      () => {},
    );
    const rooms = this.ch.rooms().then(
      (r) => {
        if (!roomsTurn.take()) return;
        this.roomsIn = true;
        this.roomsFloor.value = r;
      },
      () => {},
    );
    await Promise.all([guard, rooms]);
  }

  private follow(): () => void {
    if (this.human === null) return () => {};
    const { ch, was } = this;
    const lent = this.lend(this.code);
    let pending: { message: Message; row: CachedRow | null }[] = [];
    let unopened: number[] = [];
    let flush: ReturnType<typeof setTimeout> | undefined;
    let stopLive: (() => void) | null = null;
    let closed = false;
    let beat: ReturnType<typeof setInterval> | undefined;
    let settling: ReturnType<typeof setTimeout> | undefined;
    let answeredAt = 0;
    let openedAt = 0;
    let synced = false;
    let heardAll = false;
    let connected = 0;
    let rosterRetry: ReturnType<typeof setTimeout> | undefined;
    const readRosterFor = async (connection: number): Promise<void> => {
      const read = await this.readRoster();
      if (closed || connection !== connected) return;
      clearTimeout(rosterRetry);
      if (read) this.rosterFresh.value = true;
      else if (!this.rosterFresh.peek()) rosterRetry = setTimeout(() => void readRosterFor(connection), ROSTER_RETRY_MS);
    };
    const unsync = () => {
      connected++;
      clearTimeout(rosterRetry);
      synced = false;
      batch(() => {
        this.replayed.value = false;
        this.rosterFresh.value = false;
      });
    };
    let owed: { occurrence: string; due: number } | null = null;
    let owedRetry: ReturnType<typeof setTimeout> | undefined;
    const answerWhenSynced = () => {
      clearTimeout(owedRetry);
      if (closed || !owed) return;
      if (Date.now() >= owed.due + CHECKPOINT_WINDOW_MS) return void (owed = null);
      const ready = synced && pending.length === 0 && this.connection.peek() === "live" && this.answered.peek() && this.caughtUp.peek();
      if (!ready) return void (owedRetry = setTimeout(answerWhenSynced, CHECKPOINT_RETRY_MS));
      const { occurrence } = owed;
      owed = null;
      void this.answerCheckpoint(occurrence);
    };
    let indexing: "idle" | "running" | "again" | "off" = "idle";
    let indexed: (() => void)[] = [];
    const settle = () => {
      const waiting = indexed;
      indexed = [];
      for (const done of waiting) done();
    };
    const pass = () => {
      indexing = "running";
      void import("./history-fill.ts")
        .then(({ indexArchive }) =>
          indexArchive(ch.roomId, ch.pk, {
            index: (rows, from) => ch.indexRows(rows, { roster: this.rosterForFold.peek(), roomsFloor: this.roomsFloor.peek(), guardFloor: this.guardFloor.peek(), now: Date.now() }, from),
            hidden: () => typeof document !== "undefined" && document.hidden,
            wait: (ms) => new Promise((done) => setTimeout(done, ms)),
            stopped: () => closed,
          }),
        )
        .then(
          (out) => {
            const again = indexing === "again";
            indexing = out === "unsupported" ? "off" : "idle";
            if (again && out === "done") pass();
            else settle();
          },
          () => {
            indexing = "off";
            settle();
          },
        );
    };
    const index = (): Promise<void> => {
      if (closed || indexing === "off") return Promise.resolve();
      const done = new Promise<void>((ok) => indexed.push(ok));
      if (indexing === "idle") pass();
      else indexing = "again";
      return done;
    };
    let fetching: { done: Promise<Reach>; got: Set<(asked: number) => void> } | null = null;
    const fetchOlder: OlderHistory["fetch"] = (got) => {
      if (fetching) {
        if (got) fetching.got.add(got);
        return fetching.done;
      }
      const listeners = new Set(got ? [got] : []);
      const done = import("./history-fill.ts")
        .then(async ({ backfill, reach }) => {
          const out = await backfill(ch.roomId, ch.pk, {
            older: (before, limit) => ch.olderRows(before, limit),
            hidden: () => false,
            wait: (ms) => new Promise((ok) => setTimeout(ok, ms)),
            stopped: () => closed,
            cap: OLDER_PER_CLICK,
            gap: OLDER_GAP_MS,
            got: (asked) => {
              for (const l of listeners) l(asked);
            },
          });
          if (out === "failed") throw new Error("the relay didn't send older messages; try again in a minute");
          await index();
          return reach(ch.roomId, ch.pk);
        })
        .finally(() => (fetching = null));
      fetching = { done, got: listeners };
      return done;
    };
    this.fetchOlder = fetchOlder;
    const here = () => {
      if (closed) return;
      answeredAt = Date.now();
      void ch.presence({ client: "app" }).catch(() => {});
    };
    const opened = (messages: readonly Message[]) =>
      noteOpened(
        readerOf(ch.roomId, ch.pk),
        messages.map((m) => m.seq),
      );
    const landUnopened = () => {
      if (!unopened.length) return;
      this.unread.value = [...this.unread.peek(), ...unopened].slice(-REACH);
      noteUnopened(readerOf(ch.roomId, ch.pk), unopened);
      unopened = [];
    };
    const landed = () =>
      batch(() => {
        if (synced) this.replayed.value = true;
        if (heardAll) this.allSent.value = true;
      });
    const enqueue = (message: Message, row: CachedRow | null) => {
      pending.push({ message, row });
      flush ??= setTimeout(() => {
        const batched = pending;
        pending = [];
        flush = undefined;
        batch(() => {
          this.messages.value = merged(
            this.messages.peek(),
            batched.map((b) => holdImages(b.message)),
          );
          opened(batched.map((b) => b.message));
          landUnopened();
        });
        landed();
        lent.emit({ _tag: "Head", seq: Math.max(...batched.map((b) => b.message.seq)) });
        if (batched.some((b) => b.message.kind === "event" && b.message.ev?.op === "card")) noteAgentWorked();
        void rememberRows(
          ch.roomId,
          ch.pk,
          batched.flatMap((b) => (b.row ? [b.row] : [])),
        ).then(
          () => void index(),
          () => {},
        );
      }, 30);
    };
    const askWhoIsHere = () => void ch.presence({ client: "probe", query: true }).catch(() => {});
    const settled = () => {
      const heard = [...this.online.peek()].filter(([, o]) => o.at >= openedAt);
      batch(() => {
        if (heard.length !== this.online.peek().size) this.online.value = new Map(heard);
        this.answered.value = true;
      });
    };
    const waitForAnswers = () => {
      const known = [...this.online.peek().keys()];
      openedAt = Date.now();
      this.answered.value = false;
      clearTimeout(settling);
      settling = setTimeout(() => {
        const online = this.online.peek();
        if (known.every((pk) => (online.get(pk)?.at ?? 0) >= openedAt)) return settled();
        askWhoIsHere();
        settling = setTimeout(settled, PRESENCE_MISSING_MS);
      }, PRESENCE_SETTLE_MS);
    };
    const onEvent = (ev: FollowEvent) => {
      switch (ev._tag) {
        case "Open":
          markOnce("kiwi:live");
          unsync();
          this.connection.value = "live";
          lent.emit({ _tag: "Open" });
          if (ev.kind !== "page") {
            void this.refreshRequests();
            void readRosterFor(connected);
          }
          askWhoIsHere();
          waitForAnswers();
          here();
          beat ??= setInterval(here, APP_BEACON_MS);
          return;
        case "Message":
          this.failed.delete(ev.message.seq);
          return enqueue(ev.message, ev.row);
        case "Unread":
          unopened.push(ev.seq);
          if (ev.failed) this.failed = newestFailed([...this.failed, ev.seq], this.base.peek());
          if (!pending.length) landUnopened();
          if (ev.row)
            void rememberRow(ch.roomId, ch.pk, ev.row).then(
              () => void index(),
              () => {},
            );
          return;
        case "Presence":
          this.online.value = hear(this.online.peek(), ev.presence, Date.now());
          if (ev.presence.query && ev.presence.pk !== ch.pk && Date.now() - answeredAt >= ANSWER_GAP_MS) here();
          return;
        case "Roster":
          void this.refreshRequests();
          return void readRosterFor(connected);
        case "Request":
          lent.emit({ _tag: "Request" });
          return void this.refreshRequests();
        case "Read":
          this.marks.value = addMarks(this.marks.peek(), ev.reads, ev.snapshot);
          return;
        case "Info":
          this.infoAt.value = this.infoAt.peek() + 1;
          window.dispatchEvent(new CustomEvent(ICON_LIVE, { detail: this.code }));
          return;
        case "Checkpoint":
          owed = { occurrence: ev.occurrence, due: ev.due };
          return answerWhenSynced();
        case "Synced":
          synced = true;
          heardAll = true;
          if (!pending.length) landed();
          return answerWhenSynced();
        case "Head":
        case "Status":
          return;
        case "Down":
          unsync();
          this.connection.value = "reconnecting";
          return;
        case "Failed":
          if (!this.onGone(errorOf(ev.error))) this.connection.value = "reconnecting";
          return;
      }
    };
    const early = new Set<number>();
    const earlyUnread = new Set<number>();
    let earlyBase = false;
    let painted = false;
    const steps = onceEach({
      head: () => ch.head(),
      roster: () => this.loadRoster(),
      requests: this.refreshRequests,
      rotate: () => (ch.isOwner ? ch.rotateIfDue().catch((err: unknown) => (this.onGone(err), false)) : Promise.resolve(false)),
      cache: () =>
        reopenCached(ch.roomId, ch.pk, ch.reopenRows, REACH)
          .then((cache) => {
            markOnce("kiwi:cache-open");
            this.failed = newestFailed([...this.failed, ...cache.opened.flatMap((m) => ("unread" in m && m.failed ? [m.seq] : []))], this.base.peek());
            return cache;
          })
          .catch(() => null),
      plan: (opened, head) => planCached(ch.roomId, ch.pk, opened, head, REACH).catch(() => null),
      snapshot: () => ch.snapshot(),
      kept: async () => {
        const sealed = await readKept(ch.roomId, ch.pk).catch(() => null);
        markOnce("kiwi:kept-read");
        const kept = sealed ? asKept(await ch.openKept(sealed).catch(() => null)) : null;
        markOnce("kiwi:kept-open");
        return kept;
      },
      early: (cached, kept) => {
        if (closed || painted) return;
        batch(() => {
          if (!this.rosterIn.peek()) this.roster.value = kept.roster;
          if (kept.base) {
            earlyBase = true;
            this.base.value = this.base.peek() ?? kept.base;
          }
          if (!this.guardIn) this.guardFloor.value = kept.guardFloor;
          if (!this.roomsIn) this.roomsFloor.value = kept.roomsFloor;
          this.docLines.value = Object.entries(this.docLines.peek()).reduceRight(
            (all, [thread, lines]) => withDocLines(all, thread, this.replaced.has(thread) ? lines : addedDocLines(kept.docLines[thread], lines)),
            kept.docLines,
          );
          this.openedLines.value = this.docLines.peek();
          if (cached?.unread.length) {
            const seen = cached.unread;
            for (const seq of seen) earlyUnread.add(seq);
            noteUnopened(readerOf(ch.roomId, ch.pk), seen);
            this.unread.value = [...new Set([...this.unread.peek(), ...seen])].slice(-REACH);
          }
          if (cached?.messages.length) {
            const shown = holdAll(cached.messages);
            for (const m of shown) early.add(m.seq);
            opened(shown);
            this.messages.value = merged(this.messages.peek(), shown);
          }
          this.ready.value = true;
        });
      },
      paint: (cached, base) => {
        if (closed) return;
        painted = true;
        batch(() => {
          if (cached?.unread.length || earlyUnread.size) {
            const seen = cached?.unread ?? [];
            noteUnopened(readerOf(ch.roomId, ch.pk), seen);
            this.unread.value = handOver(
              this.unread.peek().map((seq) => ({ seq })),
              earlyUnread,
              seen.map((seq) => ({ seq })),
            )
              .map((u) => u.seq)
              .slice(-REACH);
          }
          if (cached?.messages.length || early.size) {
            const kept = holdAll(cached?.messages ?? []);
            this.messages.value = handOver(this.messages.peek(), early, kept);
            opened(kept);
            if (kept.some((m) => m.kind === "event" && m.ev?.op === "card")) noteAgentWorked();
          }
          if (base || earlyBase) this.base.value = base;
          this.ready.value = true;
        });
        void index();
      },
    });
    warmUp(steps, was, REACH);
    void untilOpen(
      () => openChannel(steps, was, REACH),
      () => {
        this.connection.value = "reconnecting";
      },
      () => closed,
    )
      .then((opened) => {
        if (closed) return;
        batch(() => {
          if (opened.fresh) {
            this.messages.value = [];
            this.base.value = null;
          }
          this.unread.value = this.unread.peek().filter((seq) => seq <= opened.since);
          this.allSent.value = false;
          this.start.value = { head: opened.head, whole: opened.whole };
        });
        stopLive = ch.follow(opened.since, onEvent);
      })
      .catch((err: unknown) => {
        if (!closed) this.onGone(err);
      });
    return () => {
      closed = true;
      if (this.fetchOlder === fetchOlder) this.fetchOlder = null;
      settle();
      stopLive?.();
      clearTimeout(flush);
      clearTimeout(settling);
      clearTimeout(owedRetry);
      clearTimeout(rosterRetry);
      clearInterval(beat);
      lent.release();
    };
  }

  private trimSoon(): () => void {
    const t = setTimeout(() => this.trim(), 0);
    return () => clearTimeout(t);
  }

  private trim(): void {
    if (!this.start.peek()) return;
    const messages = this.messages.peek();
    const next = trimmed(messages, this.rosterForFold.peek(), Date.now(), this.roomsFloor.peek(), this.guardFloor.peek(), this.base.peek(), this.keep, undefined, this.failed);
    if (!next) return;
    const lean = leanNow();
    if (!lean) return void leanLoaded().then(() => this.trim());
    const out = messages.filter((m) => m.seq <= next.n);
    this.failed = newestFailed(this.failed, next);
    batch(() => {
      this.base.value = next;
      this.messages.value = messages.filter((m) => m.seq > next.n);
      this.unread.value = this.unread.peek().filter((seq) => seq > next.n);
      this.reach.value = lean.leanTail(this.reach.peek(), out, LEAN);
      if (this.back.peek().length) this.back.value = [...this.back.peek(), ...out];
    });
  }

  private syncSettings(): void {
    if (this.closed || !this.ch.isOwner || !this.caughtUp.peek() || !this.guardIn || !this.roomsIn) return;
    if (this.syncing) {
      this.syncAgain = true;
      return;
    }
    this.syncing = true;
    void import("./settings-sync.ts")
      .then((m) => m.syncSettings(this.ch, this.state.peek(), this.guardFloor.peek(), this.roomsFloor.peek()))
      .then(
        (changed) => (changed ? this.readInfo() : undefined),
        () => {},
      )
      .finally(() => {
        this.syncing = false;
        if (!this.syncAgain) return;
        this.syncAgain = false;
        this.syncSettings();
      });
  }

  private reconcile(): void {
    if (!this.ch.isOwner || !this.caughtUp.peek() || this.roster.peek().length === 0) return;
    if (this.reconciling) {
      this.reconcileAgain = true;
      return;
    }
    this.reconciling = true;
    this.ch
      .reconcilePosting(this.state.peek(), this.roster.peek())
      .then(
        async (changed) => {
          if (changed.length) await this.refreshRoster();
        },
        () => {},
      )
      .finally(() => {
        this.reconciling = false;
        if (!this.reconcileAgain) return;
        this.reconcileAgain = false;
        this.reconcile();
      });
  }

  private sayWhoLeft(): void {
    if (!this.ch.isOwner || !this.caughtUp.peek()) return;
    const { gone, head } = this.state.peek();
    const left = leftUnsaid(this.roster.peek(), gone);
    if (left.length) void this.ch.sayWhoLeft(left, head).catch(() => {});
  }

  private snapshotIfDue(head: number): void {
    if (!this.ch.isOwner || this.snapshotBusy || head < this.snapshotNext) return;
    this.snapshotBusy = true;
    this.ch
      .snapshotIfDue()
      .then(async (n) => {
        this.snapshotNext = nextSnapshotTry(head, n ?? (await this.ch.snapshotAt()) ?? 0);
      })
      .catch((err: unknown) => {
        if (!(err instanceof Error) || !err.message.includes(SNAPSHOT_TOO_LARGE)) return;
        this.snapshotNext = Infinity;
        this.snapshotTooBig.value = true;
      })
      .finally(() => {
        this.snapshotBusy = false;
      });
  }

  private postReviewChecks(): void {
    const state = this.state.value;
    if (!this.ch.isOwner || !this.caughtUp.value || !state.repos.length) return;
    if (this.checksBusy) {
      this.checksAgain = true;
      return;
    }
    this.checksBusy = true;
    this.checksAgain = false;
    void import("./review-chores.ts")
      .then((m) => m.postReviewChores(this.ch, state))
      .catch(() => {})
      .finally(() => {
        this.checksBusy = false;
        if (this.checksAgain) this.postReviewChecks();
      });
  }

  private tendDocs(): void {
    const now = Date.now();
    if (!this.ch.isOwner || !this.caughtUp.value || this.docsBusy || now < this.docsNext) return;
    this.docsBusy = true;
    const state = this.state.value;
    void import("./doc-chores.ts")
      .then((m) => {
        this.docsNext = now + m.DOC_CHORES_EVERY_MS;
        return m.tendDocs(this.ch, state, now);
      })
      .catch(() => {})
      .finally(() => {
        this.docsBusy = false;
      });
  }

  private drainGithub(): void {
    if (this.ch.isOwner && this.state.peek().repos.length) void this.chore("drain", () => this.ch.drainGithub());
  }

  private githubRules(): () => void {
    this.syncGithubRules();
    const every = setInterval(() => this.syncGithubRules(), 10 * 60_000);
    return () => clearInterval(every);
  }

  private syncGithubRules(): void {
    const state = this.state.peek();
    if (!this.ch.isOwner || !this.caughtUp.peek() || !state.repos.length || this.rulesBusy) return;
    this.rulesBusy = true;
    void this.githubChores(state).finally(() => {
      this.rulesBusy = false;
    });
  }

  private async githubChores(state: ChannelState): Promise<void> {
    const status = await this.chore("status", () => this.ch.githubStatus());
    if (status) this.health({ status });
    await this.chore("rules", () => this.ch.syncGithubRules(state.repos, [...state.github.rules.values()]));
    await this.chore("releases", () => this.ch.syncGithubReleases(state.repos, [...state.github.releases.values()].flat()));
    for (const repo of state.repos) {
      const key = repo.toLowerCase();
      if (Date.now() - (this.githubSynced.get(key) ?? -Infinity) < GITHUB_SYNC_MS) continue;
      this.health({ syncing: repo });
      const sent = await this.chore("sync", () => this.ch.syncGithub(repo, this.state.peek().github), repo);
      this.health({ syncing: null });
      if (sent !== null) this.githubSynced.set(key, Date.now());
    }
  }

  private health(change: Partial<GithubHealth>): void {
    this.githubHealth.value = { ...this.githubHealth.peek(), ...change };
  }

  private chore<T>(what: GithubChore, run: () => Promise<T>, repo?: string): Promise<T | null> {
    const others = () => this.githubHealth.peek().errors.filter((e) => e.what !== what || e.repo !== repo);
    return run().then(
      (value) => {
        if (this.githubHealth.peek().errors.length) this.health({ errors: others() });
        return value;
      },
      (err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        if (!OLDER_APP.test(message)) this.health({ errors: [...others(), { what, ...(repo ? { repo } : {}), message, at: Date.now() }] });
        return null;
      },
    );
  }

  private every(ms: number, run: () => void): () => void {
    run();
    const t = setInterval(run, ms);
    return () => clearInterval(t);
  }
}
