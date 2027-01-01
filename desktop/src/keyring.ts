import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";

import {
  openKept as openSealedKept,
  openRows as openSealedRows,
  reopenRows as reopenSealedRows,
  packKept,
  packRow,
  packEnvelope,
  type CachedKept,
  type CachedRow,
  type Reopened,
  type Unread,
} from "@kiwi/core/cache-row.ts";
import { Channel, ChannelGone, RelayError, Relay, Unreachable, eachLive, fetchRelay, type Live, type PresenceFields } from "@kiwi/core/client.ts";
import type { MemberRefusal } from "@kiwi/core/client/errors.ts";
import { mergeLists, type DeviceLink, type DeviceList, type ListSet } from "@kiwi/core/devices.ts";
import type { DocStore } from "@kiwi/core/doc/hub.ts";
import { heldPipe, type PipeIn } from "@kiwi/core/doc/held-pipe.ts";
import { pipeDoc } from "@kiwi/core/doc/pipe.ts";
import { DOC_LEVEL } from "@kiwi/core/doc/level.ts";
import { keepSeen, newRoomId, type ChannelAccess } from "@kiwi/core/crypto.ts";
import { encodeJoinCode, ownerFingerprint } from "@kiwi/core/join-code.ts";
import { generateIdentity, type Identity } from "@kiwi/core/identity.ts";
import type { JoinClaims, Member, MemberInfo } from "@kiwi/core/membership.ts";
import { handleFor } from "@kiwi/core/names.ts";
import { cleanPersonalities } from "@kiwi/core/personalities.ts";
import { PRESETS } from "@kiwi/core/presets.ts";
import { PAGE_LIMIT, type Message } from "@kiwi/core/protocol.ts";
import type { FoldBase } from "@kiwi/core/state.ts";
import type { SigningBudget } from "@kiwi/core/sas.ts";
import {
  CHANNEL_CALLS,
  type CallResult,
  type ChannelCallName,
  type ChannelCalls,
  type ChannelIdentityView,
  type ChannelOps,
  type ChannelView,
  type DocEvent,
  type FollowEvent,
  type FollowOptions,
  type JoinCheck,
  type HistoryAround,
  type HistorySearch,
  type RelayHas,
  type OlderRows,
  type WireError,
} from "./bridge.ts";
import { indexKey, SearchHost, type SearchPlace } from "./search-host.ts";
import type { FoldInputs, IndexHit, Searched } from "./search-types.ts";

const OLDER_PAGE = 500;
const DOC_SYNC_MS = 4_000;
const OLD_WRITER = "A newer Channels writes in this thread. Restart Channels to keep typing";
import { channelAccess, isMaking, publicChannel, REQUEST_GONE, STILL_MAKING, type Settled } from "./seats.ts";

export interface KeyHost {
  relay(): string;
  signedOut?(): boolean;
  seats(): readonly ChannelIdentityView[];
  save(entry: ChannelIdentityView, approvedRequest?: string): Promise<void>;
  access(code: string, pk: string, access: ChannelAccess): Promise<void>;
  forget(code: string): Promise<void>;
  settle(code: string, how: Settled): Promise<boolean>;
  prove(code: string, memberPk: string): Promise<JoinClaims | null>;
  githubToken(): Promise<string | null>;
  person(): string | null;
  mine(): readonly string[] | null;
  budget: SigningBudget;
  search?: () => SearchPlace | null;
  aside?: { put(code: string): Promise<void>; back(code: string): Promise<void>; closing(code: string, on: boolean): Promise<void> };
  docStore?: (seat: { roomId: string; pk: string; sk: string }) => DocStore | null;
}

const RELAY_HAS_MS = 10_000;
const FINISH_AGAIN_MS = 15_000;
const FINISH_AGAIN_MAX_MS = 300_000;

const refusedToMake = (e: unknown): boolean => e instanceof RelayError && e.tagged && e.status >= 400 && e.status < 500 && e.status !== 409;

const saysNoChannel = (e: unknown): boolean => e instanceof RelayError && e.tagged && e.status === 404 && e.tag === "ChannelGone";

const hasIt = (e: MemberRefusal, own: boolean): RelayHas => {
  if (!(e instanceof ChannelGone)) return e instanceof RelayError && e.tagged ? "yes" : "away";
  if (e.why === "closed") return "no";
  return own ? "away" : "yes";
};

const runtime = ManagedRuntime.make(Layer.succeed(Relay, fetchRelay));

const identityOf = (c: ChannelIdentityView): Identity => ({ name: c.idName ?? c.label, pk: c.pk, sk: c.sk, ...(c.xpk ? { xpk: c.xpk } : {}), ...(c.xsk ? { xsk: c.xsk } : {}) });

const keysOf = (id: Identity): Pick<ChannelIdentityView, "pk" | "sk" | "xpk" | "xsk"> => ({ pk: id.pk, sk: id.sk, ...(id.xpk ? { xpk: id.xpk } : {}), ...(id.xsk ? { xsk: id.xsk } : {}) });

export const isCall = (name: unknown): name is ChannelCallName => typeof name === "string" && (CHANNEL_CALLS as readonly string[]).includes(name);

const field = (v: unknown, k: string): unknown => (v && typeof v === "object" ? (v as Record<string, unknown>)[k] : undefined);

const linksIn = (v: unknown): v is DeviceLink[] => Array.isArray(v) && v.length > 0 && v.every((l) => !!l && typeof l === "object");

function listSetOf(v: unknown): ListSet[] {
  const links = field(v, "links");
  const branches = field(v, "branches");
  return linksIn(links) ? [{ links, branches: Array.isArray(branches) ? branches.filter(linksIn) : [] }] : [];
}

function asOf(v: unknown): Partial<MemberInfo> | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "object" || Array.isArray(v)) throw new Error("bad request");
  return v as Partial<MemberInfo>;
}

export function editable(m: Member | undefined): Member {
  if (!m || !m.active || m.unverified || m.owner) throw new Error("that member isn't one whose record you can change");
  return m;
}

export function wireError(e: unknown): WireError {
  if (e instanceof ChannelGone) return { kind: "gone", why: e.why };
  if (e instanceof RelayError) return { kind: "relay", status: e.status, message: e.message, ...(e.tagged ? { tag: e.tag } : {}) };
  if (e instanceof Unreachable) return { kind: "unreachable", message: e.cause instanceof Error ? e.cause.message : "can't reach the relay" };
  if (e instanceof TypeError) return { kind: "unreachable", message: e.message };
  if (e instanceof Error) {
    const tag: unknown = (e as { _tag?: unknown })._tag;
    return { kind: "other", message: e.message, ...(typeof tag === "string" ? { tag } : {}) };
  }
  return { kind: "other", message: String(e) };
}

interface Follow {
  code: string;
  stop: () => void;
  presence: ((p: PresenceFields) => Effect.Effect<void>) | null;
}

function watched(ev: Live): FollowEvent | null {
  switch (ev._tag) {
    case "Open":
    case "Info":
    case "Roster":
    case "Request":
      return { _tag: ev._tag };
    case "Head":
      return { _tag: "Head", seq: ev.seq };
    case "Ready":
      return { _tag: "Head", seq: ev.head };
    default:
      return null;
  }
}

const indexName = (roomId: string, pk: string): string => `${roomId}-${pk.replace(/[^A-Za-z0-9_-]/g, "")}.idx`;

export class Keyring implements ChannelOps {
  private readonly open = new Map<string, Channel>();
  private readonly making = new Set<string>();
  private again: ReturnType<typeof setTimeout> | undefined;
  private againMs = FINISH_AGAIN_MS;
  private readonly asked = new Map<string, Promise<Settled["kind"]>>();
  private asking = new AbortController();
  private stops = 0;
  private readonly joinChecks = new Set<{ code: string; cancelled: boolean }>();
  private readonly follows = new Map<number, Follow>();
  private readonly docUsers = new Map<string, number>();
  private nextSub = 1;
  private heard: { text: string; lists: Promise<Map<string, DeviceList>> } | null = null;
  private searching: { host: SearchHost; place: SearchPlace } | null | undefined;

  constructor(private readonly host: KeyHost) {}

  private seat(code: string, member: boolean): ChannelIdentityView {
    const s = this.host.seats().find((c) => c.code === code && (member ? !!c.access : !c.access));
    if (!s) throw new Error(member ? "this app isn't in that channel" : "this app has no join request for that channel");
    if (!this.here(s)) throw new Error(`this channel is on ${s.relay}, not the relay this app uses now; switch back to it in Settings to open it`);
    return s;
  }

  private here(seat: ChannelIdentityView): boolean {
    return seat.relay === undefined || seat.relay === this.host.relay();
  }

  private channel(code: string): Channel {
    const seat = this.seat(code, true);
    const access = channelAccess(seat);
    if (!access) throw new Error("this app has no keys for that channel");
    const key = `${code}\n${seat.pk}`;
    const relay = this.host.relay();
    const had = this.open.get(key);
    if (had && had.relay === relay) {
      if (access.epoch > had.access.epoch || Object.keys(access.keys).some((e) => !had.access.keys[e]))
        had.access = { ...had.access, ...access, keys: { ...had.access.keys, ...access.keys }, ...keepSeen(had.access, access) };
      return had;
    }
    const docStore = this.host.docStore?.({ roomId: access.roomId, pk: seat.pk, sk: seat.sk }) ?? null;
    const ch = new Channel(access, relay, identityOf(seat), (a) => void this.host.access(code, seat.pk, a).catch(() => {}), { docStore, keepInfo: true });
    this.open.set(key, ch);
    return ch;
  }

  async callRaw(code: string, op: ChannelCallName, args: readonly unknown[]): Promise<unknown> {
    if (!isCall(op)) throw new Error("no such call");
    const ch = this.channel(code);
    const list = await this.trusted(ch, op, args);
    if (op === "close") await this.host.aside?.closing(code, true);
    const fn = ch[op] as unknown as (...a: unknown[]) => Promise<unknown>;
    return fn.apply(ch, list);
  }

  private async trusted(ch: Channel, op: ChannelCallName, args: readonly unknown[]): Promise<unknown[]> {
    const person = this.host.person();
    const who = person ? { person } : {};
    switch (op) {
      case "requests":
        return [{ budget: this.host.budget, ...(field(args[0], "person") !== undefined ? { ...who, mine: this.host.mine(), lists: await this.listsIn(field(args[0], "lists")) } : {}) }];
      case "autoApprove":
        if (!person) throw new Error("make your person key first");
        return [person, [...PRESETS, ...cleanPersonalities(args[1])], this.host.mine(), await this.listsIn(args[3])];
      case "approve":
      case "checkRequest": {
        const id = field(args[0], "id");
        const req = (await ch.requests()).find((r) => r.id === id);
        if (!req) throw new Error("that join request isn't waiting any more");
        return op === "approve" ? [req, asOf(args[1]), who] : [req];
      }
      case "updateScopes":
      case "updatePersona":
      case "updateNickname":
      case "updatePowers": {
        const pk = field(args[0], "pk");
        return [editable((await ch.members()).find((x) => x.pk === pk)), ...args.slice(1)];
      }
      case "reconcilePosting":
        return [args[0]];
      case "history": {
        const since = args[0];
        return [typeof since === "number" && Number.isInteger(since) && since >= 0 ? since : 0];
      }
      case "setGithubRepos":
        return [args[0], Array.isArray(args[0]) && args[0].length ? await this.host.githubToken() : null];
      default:
        return [...args];
    }
  }

  private listsIn(given: unknown): Promise<Map<string, DeviceList>> {
    const sets = given instanceof Map ? [...given.values()].flatMap((l) => listSetOf(field(l, "from"))) : [];
    const text = JSON.stringify(sets);
    if (this.heard?.text !== text) this.heard = { text, lists: mergeLists(sets) };
    return this.heard.lists;
  }

  call<K extends ChannelCallName>(code: string, op: K, ...args: Parameters<ChannelCalls[K]>): Promise<CallResult<K>> {
    return this.callRaw(code, op, args) as Promise<CallResult<K>>;
  }

  async create(name: string, token: string | null, me: { name: string } | null): Promise<ChannelView> {
    const handle = me ? handleFor(me.name) : "human";
    const owner = await generateIdentity(handle);
    const info = me ? { name: handle, role: "owner", kind: "human" as const, display: me.name } : { name: "human", role: "owner" };
    const roomId = newRoomId();
    const code = encodeJoinCode({ roomId, ownerFp: await ownerFingerprint(owner.pk) });
    const seat: ChannelIdentityView = { label: name, idName: owner.name, ...keysOf(owner), roomId, code, at: Date.now(), name };
    const { stops } = this;
    this.making.add(code);
    try {
      await this.host.save({ ...seat, creating: true });
      const relay = this.host.relay();
      const made = await Channel.create(relay, owner, info, [], roomId, token, name).catch(async (e: unknown) => {
        if (refusedToMake(e)) await this.host.forget(code);
        else if ((await this.host.settle(code, { kind: "unanswered", pk: owner.pk, relay }).catch(() => false)) && stops === this.stops && !this.host.signedOut?.()) this.finishLater();
        throw e;
      });
      const entry: ChannelIdentityView = { ...seat, access: made.access };
      if (!(await this.host.settle(code, { kind: "made", pk: owner.pk, relay, access: made.access }))) throw new Error("the channel was made, but its key wasn't here any more");
      return publicChannel(entry);
    } finally {
      this.making.delete(code);
    }
  }

  private finishLater(): void {
    clearTimeout(this.again);
    this.again = setTimeout(() => {
      this.againMs = Math.min(this.againMs * 2, FINISH_AGAIN_MAX_MS);
      void this.finish(true);
    }, this.againMs);
  }

  async finishCreating(): Promise<void> {
    this.againMs = FINISH_AGAIN_MS;
    await this.finish(false);
  }

  private async finish(waitingOnly: boolean): Promise<void> {
    clearTimeout(this.again);
    this.again = undefined;
    if (this.host.signedOut?.()) return;
    const { signal } = this.asking;
    const relay = this.host.relay();
    let unanswered = false;
    for (const seat of this.host.seats().filter((c) => isMaking(c) && c.code && !this.making.has(c.code) && this.here(c) && !(waitingOnly && c.unmade))) {
      const how = await this.ask(relay, seat.code!, seat);
      if (signal.aborted) return;
      if (how === "unanswered" && !seat.unmade) unanswered = true;
    }
    if (unanswered && relay === this.host.relay()) this.finishLater();
  }

  private ask(relay: string, code: string, seat: ChannelIdentityView): Promise<Settled["kind"]> {
    const key = `${relay}\n${code}`;
    const running = this.asked.get(key);
    if (running) return running;
    const asked = this.settleBy(relay, code, seat).finally(() => {
      if (this.asked.get(key) === asked) this.asked.delete(key);
    });
    this.asked.set(key, asked);
    return asked;
  }

  private async settleBy(relay: string, code: string, seat: ChannelIdentityView): Promise<Settled["kind"]> {
    const { signal } = this.asking;
    const { pk } = seat;
    const how = await Channel.resume(relay, code, identityOf(seat), signal).then(
      (access): Settled => ({ kind: "made", pk, relay, access }),
      (e: unknown): Settled => ({ kind: saysNoChannel(e) ? "unmade" : "unanswered", pk, relay }),
    );
    const known = how.kind === "unmade" ? seat.unmade : how.kind === "unanswered" && (seat.unmade || seat.unanswered);
    if (known || signal.aborted) return how.kind;
    try {
      await this.host.settle(code, how);
    } catch {
      // It couldn't be saved: the seat stays as it was for the next start.
    }
    return how.kind;
  }

  quiet(): void {
    clearTimeout(this.again);
    this.again = undefined;
    this.asked.clear();
    this.asking.abort();
    this.asking = new AbortController();
  }

  async requestJoin(code: string, name: string, key?: Identity, beforeSend?: () => void): Promise<ChannelView> {
    const prior = this.host.seats().find((c) => c.code === code && !c.access && !c.imported);
    if (prior && isMaking(prior)) throw new Error(STILL_MAKING);
    const identity = prior && (prior.idName ?? prior.label) === name ? identityOf(prior) : (key ?? (await generateIdentity(name)));
    const claim = await this.host.prove(code, identity.pk);
    const r = await Channel.requestJoin(this.host.relay(), code, identity, { name }, claim ?? undefined, beforeSend);
    const entry: ChannelIdentityView = { label: identity.name, idName: identity.name, ...keysOf(identity), code, requestId: r.requestId };
    await this.host.save(entry);
    return publicChannel(entry);
  }

  async joinStatus(code: string): Promise<JoinCheck> {
    const check = { code, cancelled: false };
    this.joinChecks.add(check);
    try {
      return await this.checkJoin(code, check);
    } finally {
      this.joinChecks.delete(check);
    }
  }

  private async checkJoin(code: string, check: { cancelled: boolean }): Promise<JoinCheck> {
    const seat = this.seat(code, false);
    const requestId = seat.requestId ?? "";
    const id = identityOf(seat);
    const st = await Channel.joinStatus(this.host.relay(), code, id, requestId);
    if (st.status === "denied" || st.status === "refused") return { status: "denied" };
    if (st.status === "pending") return { status: "pending", code: st.code };
    const members: Member[] = await new Channel(st.access, this.host.relay(), id).members().catch(() => []);
    const record = members.find((x) => x.pk === id.pk && !x.unverified);
    const idName = record && record.name !== id.name ? record.name : id.name;
    const entry: ChannelIdentityView = { label: idName, idName, ...keysOf(id), roomId: st.access.roomId, code, access: st.access, at: Date.now() };
    const stillWanted = () => {
      if (check.cancelled) throw new Error(REQUEST_GONE);
    };
    stillWanted();
    await this.host.save(entry, requestId);
    stillWanted();
    return { status: "in", channel: publicChannel(entry) };
  }

  async deleteUnmade(code: string): Promise<void> {
    if (!(await this.host.settle(code, { kind: "drop" }))) throw new Error("the relay has this channel after all, so its key was kept");
  }

  async forget(code: string): Promise<void> {
    for (const check of this.joinChecks) if (check.code === code) check.cancelled = true;
    const s = this.searcher();
    if (s) {
      await s.host.forget(code);
      for (const c of this.host.seats()) {
        const roomId = c.code === code ? channelAccess(c)?.roomId : undefined;
        if (roomId) await s.place.remove(s.place.file(indexName(roomId, c.pk)));
      }
    }
    this.letGo(code);
    await this.host.forget(code);
  }

  async relayHas(code: string): Promise<RelayHas> {
    const ch = this.channel(code);
    const has = await runtime.runPromise(
      ch.fx.head().pipe(
        Effect.timeoutOrElse({ duration: RELAY_HAS_MS, orElse: () => Effect.fail(new Unreachable({ cause: new Error(`no answer in ${RELAY_HAS_MS / 1000}s`) })) }),
        Effect.as<RelayHas>("yes"),
        Effect.catch((e) => Effect.succeed(hasIt(e, ch.identity.pk === ch.access.ownerPk))),
      ),
    );
    if (has !== "no") await this.stillOpen(code);
    return has;
  }

  async settleClosing(): Promise<void> {
    for (const seat of this.host.seats().filter((c) => c.closing && c.code && c.access && this.here(c))) await this.relayHas(seat.code!).catch(() => {});
  }

  private async stillOpen(code: string): Promise<void> {
    if (this.host.seats().some((c) => c.code === code && c.closing)) await this.host.aside?.closing(code, false);
  }

  async setAside(code: string): Promise<boolean> {
    if (!this.host.aside) throw new Error("this app can't set a channel aside");
    if ((await this.relayHas(code)) === "yes") return false;
    await this.host.aside.put(code);
    this.letGo(code);
    return true;
  }

  async bringBack(code: string): Promise<void> {
    if (!this.host.aside) throw new Error("this app can't set a channel aside");
    await this.host.aside.back(code);
  }

  private letGo(code: string): void {
    for (const [sub, f] of this.follows) {
      if (f.code !== code) continue;
      f.stop();
      this.follows.delete(sub);
    }
    for (const k of [...this.open.keys()]) if (k.startsWith(`${code}\n`)) this.open.delete(k);
  }

  async presence(code: string, p: PresenceFields): Promise<void> {
    const f = [...this.follows.values()].find((x) => x.code === code && x.presence);
    if (f?.presence) await Effect.runPromise(f.presence(p));
  }

  async openRows(code: string, rows: readonly unknown[]): Promise<(Message | Unread | null)[]> {
    const access = channelAccess(this.seat(code, true));
    if (!access) return rows.map(() => null);
    const opened = await openSealedRows(rows, access.roomId, access.keys);
    return this.channel(code)
      .learnRooms(opened)
      .catch(() => opened);
  }

  async reopenRows(code: string, rows: readonly unknown[]): Promise<Reopened> {
    const access = channelAccess(this.seat(code, true));
    if (!access) return { opened: rows.map(() => null), rows: [] };
    const out = await reopenSealedRows(rows, access.roomId, access.keys, access.epoch);
    const opened = await this.channel(code)
      .learnRooms(out.opened)
      .catch(() => out.opened);
    return { opened, rows: out.rows };
  }

  private searcher(): { host: SearchHost; place: SearchPlace } | null {
    if (this.searching === undefined) {
      const place = this.host.search?.() ?? null;
      this.searching = place
        ? {
            host: new SearchHost(
              () => place.spawn(),
              (text) => place.trouble(text),
            ),
            place,
          }
        : null;
    }
    return this.searching;
  }

  async flushSearch(): Promise<void> {
    await this.searching?.host.close();
  }

  private async searchAt(code: string): Promise<{ host: SearchHost; access: ChannelAccess } | null> {
    const s = this.searcher();
    const seat = this.seat(code, true);
    const access = channelAccess(seat);
    if (!s || !access) return null;
    await s.host.open(code, { file: s.place.file(indexName(access.roomId, seat.pk)), key: await indexKey(seat.sk, access.roomId), roomId: access.roomId });
    return { host: s.host, access };
  }

  async indexRows(code: string, rows: readonly unknown[], inputs: FoldInputs, from: number): Promise<number | null> {
    const at = await this.searchAt(code);
    if (!at) return null;
    const opened = await openSealedRows(rows, at.access.roomId, at.access.keys);
    return at.host.feed(
      code,
      opened.filter((m): m is Message => !!m && !("unread" in m)),
      inputs,
      from,
    );
  }

  async searchHistory(code: string, ask: HistorySearch): Promise<Searched | null> {
    const at = await this.searchAt(code);
    return at ? at.host.search(code, ask.query, ask.rooms, ask.limit, ask.head) : null;
  }

  async historyAround(code: string, ask: HistoryAround): Promise<IndexHit[] | null> {
    const at = await this.searchAt(code);
    return at ? at.host.around(code, ask.seq, ask.rooms, ask.span) : null;
  }

  async olderRows(code: string, before: number, limit: number): Promise<OlderRows> {
    if (!Number.isSafeInteger(before) || before <= 1) return { rows: [], done: true };
    const ch = this.channel(code);
    const since = Math.max(0, before - 1 - Math.max(1, Math.min(Number.isSafeInteger(limit) ? limit : OLDER_PAGE, PAGE_LIMIT)));
    const page = await ch.envelopes(since, before - 1 - since);
    const key = ch.access.keys[String(ch.access.epoch)];
    if (!key) return { rows: [], done: false };
    const envelopes = page.messages.filter((e) => Number.isSafeInteger(e.seq) && e.seq > since && e.seq < before).sort((a, b) => a.seq - b.seq);
    const packed = await Promise.all(envelopes.map((e) => packEnvelope(key, ch.roomId, ch.access.epoch, e).catch(() => null)));
    const lowest = envelopes[0]?.seq;
    return { rows: packed.filter((r): r is CachedRow => r !== null), done: since === 0 || lowest === undefined || lowest > since + 1 };
  }

  async keep(code: string, state: object): Promise<CachedKept | null> {
    const access = channelAccess(this.seat(code, true));
    const key = access?.keys[String(access.epoch)];
    return access && key ? packKept(key, access.roomId, access.epoch, state) : null;
  }

  async openKept(code: string, sealed: unknown): Promise<unknown> {
    const access = channelAccess(this.seat(code, true));
    const kept = access ? await openSealedKept(sealed, access.roomId, access.keys) : null;
    const base = kept && typeof kept === "object" ? (kept as { base?: FoldBase | null }).base : null;
    if (!base) return kept;
    return {
      ...(kept as object),
      base: await this.channel(code)
        .openRooms(base)
        .catch(() => base),
    };
  }

  follow(code: string, since: number, on: (e: FollowEvent) => void, opts: FollowOptions = {}): () => void {
    let ch: Channel;
    try {
      ch = this.channel(code);
    } catch (e) {
      on({ _tag: "Failed", error: wireError(e) });
      return () => {};
    }
    const sub = this.nextSub++;
    const watch = opts.watch === true;
    const f: Follow = { code, stop: () => {}, presence: null };
    const handle = (ev: Live): Effect.Effect<void> =>
      Effect.promise(async () => {
        const out = watch ? watched(ev) : await this.event(ch, ev, f);
        if (out) on(out);
      });
    const status = (line: string): Effect.Effect<void> => Effect.sync(() => on({ _tag: "Status", line }));
    const program = eachLive(ch.fx.live(Math.max(0, since), watch ? { presence: false, watch } : { presence: true, send: true }), handle, status).pipe(
      Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.void : Effect.sync(() => on({ _tag: "Failed", error: wireError(Cause.squash(cause)) })))),
    );
    const fiber = runtime.runFork(program);
    f.stop = () => void Effect.runFork(Fiber.interrupt(fiber));
    this.follows.set(sub, f);
    return () => {
      f.stop();
      this.follows.delete(sub);
    };
  }

  private async event(ch: Channel, ev: Live, f: Follow): Promise<FollowEvent | null> {
    switch (ev._tag) {
      case "Open":
        f.presence = ev.presence;
        await this.stillOpen(f.code).catch(() => {});
        return { _tag: "Open", kind: ev.kind };
      case "Message": {
        const key = ch.access.keys[String(ch.access.epoch)];
        const seq = ev.message.seq;
        const packed =
          !key || !Number.isSafeInteger(seq) || seq <= 0
            ? null
            : ev.envelope
              ? packEnvelope(key, ch.roomId, ch.access.epoch, ev.envelope, ev.message.sigOk)
              : packRow(key, ch.roomId, ch.access.epoch, ev.message);
        const row: CachedRow | null = packed ? await packed.catch(() => null) : null;
        return { _tag: "Message", message: ev.message, row };
      }
      case "Unread": {
        const key = ch.access.keys[String(ch.access.epoch)];
        const row: CachedRow | null = key ? await packEnvelope(key, ch.roomId, ch.access.epoch, ev.envelope).catch(() => null) : null;
        const why = ev.error !== undefined ? { failed: true as const } : ch.unopened.has(ev.envelope.seq) ? { later: true as const } : {};
        return { _tag: "Unread", seq: ev.envelope.seq, row, ...why };
      }
      case "Presence":
        return { _tag: "Presence", presence: ev.presence };
      case "Read":
        return { _tag: "Read", reads: [...ev.reads], snapshot: ev.snapshot };
      case "Checkpoint":
        return { _tag: "Checkpoint", occurrence: ev.occurrence, due: ev.due };
      case "Ready":
        return ev.more ? null : { _tag: "Synced", head: ev.head };
      case "Info":
      case "Roster":
      case "Request":
      case "Down":
        return { _tag: ev._tag };
      default:
        return null;
    }
  }

  doc(code: string, thread: string, th: string | null, on: (e: DocEvent) => void, level = DOC_LEVEL): PipeIn {
    const { pipe, attach } = heldPipe();
    let ch: Channel;
    try {
      ch = this.channel(code);
    } catch (e) {
      on({ _tag: "Failed", error: wireError(e) });
      return pipe;
    }
    const key = `${code}\n${thread}`;
    this.docUsers.set(key, (this.docUsers.get(key) ?? 0) + 1);
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      const left = (this.docUsers.get(key) ?? 1) - 1;
      if (left > 0) return void this.docUsers.set(key, left);
      this.docUsers.delete(key);
      void ch.closeDoc(thread);
    };
    ch.threadDoc(thread, th ?? undefined).then(
      (td) => {
        on({ _tag: "Open", th: td.th });
        const refused = (): void => {
          on({ _tag: "Failed", error: { kind: "other", message: OLD_WRITER, tag: "old-writer" } });
          release();
        };
        const real = pipeDoc(td.doc, td.awareness, on, td.whenSynced(), { level, refused }, { whole: td.whenWhole(), unreadable: td.whenUnreadable(), patienceMs: DOC_SYNC_MS });
        attach({
          ...real,
          close: () => {
            real.close();
            release();
          },
        });
      },
      (e: unknown) => {
        release();
        on({ _tag: "Failed", error: wireError(e) });
      },
    );
    return pipe;
  }

  nudge(): void {
    if (this.again !== undefined) void this.finishCreating();
    for (const ch of this.open.values()) ch.nudge();
  }

  stopAll(): void {
    this.stops++;
    this.quiet();
    for (const f of this.follows.values()) f.stop();
    this.follows.clear();
  }
}
