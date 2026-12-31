import type { Frozen } from "../state/types.ts";
import { putMemberRecord } from "./member-record.ts";
import { delegationLive } from "../delegation.ts";
import { checkKeep, type DeviceClaim, type DeviceList } from "../devices.ts";
import { cleanPersona, personaScopes, type Persona } from "../personality.ts";
import * as Effect from "effect/Effect";
import { newChannelKey } from "../crypto.ts";
import { ownerFingerprint } from "../join-code.ts";
import { MAX_NICKNAME } from "../protocol.ts";
import { sign } from "../identity.ts";
import { makeRecord, sealRecord, type Member, type MemberInfo, type PersonPowers } from "../membership.ts";
import { leftUnsaid } from "../left-unsaid.ts";
import { inlineText } from "../names.ts";
import { omit } from "../omit.ts";
import { Rejected, type OwnerOnly } from "../refusals.ts";
import { canPost, SCOPES, scopesOf, type Scope } from "../scopes.ts";
import type { ChannelState } from "../state.ts";
import type { ChannelCore } from "./core.ts";
import { ChannelGone, KeyNotRenewed, NotRemoved, RelayError, StillListed, Unreachable, type MemberRefusal, type Refused } from "./errors.ts";
import type { ChannelInfo, MemberRow } from "./info.ts";
import { ownerStatement, wrapFor } from "./keys.ts";
import { brokenAnswer, downWhy, notTheRelay, standsIn, type Relay } from "./relay.ts";
import { newestEpoch, stale } from "./sealed.ts";

const NO_RECORD = "that key has no record the owner signed: remove it instead";

export type Reconciled = Pick<ChannelState, "members" | "scopeSets" | "roleSets" | "gone" | "nicknames">;

const UNSAID_AT_ONCE = 20;

export interface MembersFx {
  unreached(): Effect.Effect<Unreachable | null, MemberRefusal, Relay>;
  leave(): Effect.Effect<void, MemberRefusal | NotRemoved | StillListed, Relay>;
  setCanPost(pk: string, post: boolean): Effect.Effect<void, Refused, Relay>;
  updateScopes(m: Member, scopes: readonly Scope[], since: number): Effect.Effect<void, Refused, Relay>;
  updateRole(m: Member, role: string | null, about: string | null | undefined, since: number): Effect.Effect<void, Refused, Relay>;
  updatePersona(m: Member, persona: Frozen<Persona | null>, since: number): Effect.Effect<void, Refused, Relay>;
  updateNickname(m: Member, nickname: string | null): Effect.Effect<void, Refused, Relay>;
  updatePowers(m: Member, powers: PersonPowers): Effect.Effect<void, Refused, Relay>;
  reconcilePosting(state: Reconciled, members?: Member[]): Effect.Effect<string[], Refused, Relay>;
  sayWhoLeft(pks: readonly string[], since: number): Effect.Effect<number, Refused, Relay>;
  remove(pk: string): Effect.Effect<void, ChannelGone | KeyNotRenewed | NotRemoved | StillListed | OwnerOnly, Relay>;
  cutDevices(list: DeviceList, keeps?: Keeps): Effect.Effect<Member[], Refused, Relay>;
  goneDevices(list: DeviceList, keeps?: Keeps): Effect.Effect<Member[], Refused, Relay>;
  dropDelegates(pks: readonly string[]): Effect.Effect<string[], Refused, Relay>;
  rotate(): Effect.Effect<number, Refused, Relay>;
  rotateIfDue(): Effect.Effect<boolean, Refused, Relay>;
  close(): Effect.Effect<void, Refused, Relay>;
}

export class ChannelMembers {
  constructor(
    private readonly ch: ChannelCore,
    private readonly info: ChannelInfo,
  ) {}

  readonly fx: MembersFx = {
    unreached: () =>
      Effect.promise(() => ownerFingerprint(this.ch.access.ownerPk)).pipe(
        Effect.flatMap((fp) => this.ch.request("/info", {}, { fp })),
        Effect.as(null),
        Effect.catch((err) => (err instanceof Unreachable && !brokenAnswer(err) && !standsIn(err) ? Effect.succeed(err) : Effect.fail(err))),
      ),

    leave: Effect.fn("Channel.leave")({ self: this }, function* (this: ChannelMembers) {
      const { name, pk } = this.ch.identity;
      const said = yield* this.saysItLeaves(name, pk);
      const { left } = yield* this.ch
        .request<{ left?: unknown }>("/members/me", { method: "DELETE" })
        .pipe(
          Effect.mapError((err) =>
            said && !(err instanceof ChannelGone) ? new StillListed({ message: `${name} is logged as gone, but the relay still lists its key (${reasonOf(err)}): leave again to finish` }) : err,
          ),
        );
      if (left !== true) return yield* notTheRelay(this.ch.relay);
    }),

    setCanPost: Effect.fn("Channel.setCanPost")({ self: this }, function* (this: ChannelMembers, pk: string, post: boolean) {
      yield* this.ch.ownerOnly();
      yield* this.ch.request(`/members/${pk}/post`, { method: "PUT", body: JSON.stringify({ post }) });
    }),

    updateScopes: Effect.fn("Channel.updateScopes")({ self: this }, function* (this: ChannelMembers, m: Member, scopes: readonly Scope[], since: number) {
      yield* this.ch.ownerOnly();
      if (m.unverified) return yield* new Rejected(NO_RECORD);
      if (m.owner) return yield* new Rejected("the owner may do everything");
      const e = this.ch.access.epoch;
      const key = this.ch.access.keys[String(e)]!;
      const info = omit(m, "active", "readOnly", "unverified", "at");
      yield* putMemberRecord(this.ch, e, key, {
        pk: () => m.pk,
        info: () => ({ ...info, later: { scopes: [...scopes], since } }),
        post: () => canPost(scopes),
      });
    }),

    updatePersona: Effect.fn("Channel.updatePersona")({ self: this }, function* (this: ChannelMembers, m: Member, persona: Persona | null, since: number) {
      yield* this.ch.ownerOnly();
      if (m.unverified) return yield* new Rejected(NO_RECORD);
      if (m.owner || m.kind === "human") return yield* new Rejected("only an agent's record carries a personality");
      const clean = persona === null ? null : cleanPersona(persona);
      if (clean === null && persona !== null) return yield* new Rejected("that personality isn't one a record can carry: check its name, role, capabilities, areas and instructions");
      const e = this.ch.access.epoch;
      const key = this.ch.access.keys[String(e)]!;
      const info = omit(m, "active", "readOnly", "unverified", "at", "persona");
      const scopes = clean ? personaScopes(clean) : [...SCOPES];
      yield* putMemberRecord(this.ch, e, key, {
        pk: () => m.pk,
        info: () => ({ ...info, ...(clean ? { persona: clean } : {}), later: { scopes, since } }),
        post: () => canPost(scopes),
      });
    }),

    updateRole: Effect.fn("Channel.updateRole")({ self: this }, function* (this: ChannelMembers, m: Member, role: string | null, about: string | null | undefined, since: number) {
      yield* this.ch.ownerOnly();
      if (m.unverified) return yield* new Rejected(NO_RECORD);
      if (m.owner) return yield* new Rejected("the owner's record isn't changed this way");
      const e = this.ch.access.epoch;
      const key = this.ch.access.keys[String(e)]!;
      const info = omit(m, "active", "readOnly", "unverified", "at");
      const laterRole = { role, ...(about !== undefined ? { about } : {}), since };
      yield* putMemberRecord(this.ch, e, key, {
        pk: () => m.pk,
        info: () => ({ ...info, laterRole }),
        post: () => canPost(m.later?.scopes ?? scopesOf(m)),
      });
    }),

    updateNickname: Effect.fn("Channel.updateNickname")({ self: this }, function* (this: ChannelMembers, m: Member, nickname: string | null) {
      yield* this.ch.ownerOnly();
      if (m.unverified) return yield* new Rejected(NO_RECORD);
      if (m.owner || m.kind === "human") return yield* new Rejected("only an agent's nickname is changed this way");
      const e = this.ch.access.epoch;
      const key = this.ch.access.keys[String(e)]!;
      const info = omit(m, "active", "readOnly", "unverified", "at", "display");
      const display = inlineText(nickname ?? "", MAX_NICKNAME);
      yield* putMemberRecord(this.ch, e, key, {
        pk: () => m.pk,
        info: () => ({ ...info, ...(display ? { display } : {}) }),
        post: () => canPost(m.later?.scopes ?? scopesOf(m)),
      });
    }),

    updatePowers: Effect.fn("Channel.updatePowers")({ self: this }, function* (this: ChannelMembers, m: Member, powers: PersonPowers) {
      yield* this.ch.ownerOnly();
      if (m.unverified) return yield* new Rejected(NO_RECORD);
      if (m.owner || m.kind !== "human") return yield* new Rejected("only a person's record says whether they add agents, answer decisions or manage agents");
      const e = this.ch.access.epoch;
      const key = this.ch.access.keys[String(e)]!;
      const info = omit(m, "active", "readOnly", "unverified", "at", "addsAgents", "answersDecisions", "managesAgents");
      const addsAgents = powers.addsAgents ?? !!m.addsAgents;
      const answersDecisions = powers.answersDecisions ?? !!m.answersDecisions;
      const managesAgents = powers.managesAgents ?? !!m.managesAgents;
      yield* putMemberRecord(this.ch, e, key, {
        pk: () => m.pk,
        info: () => ({ ...info, ...(addsAgents ? { addsAgents } : {}), ...(answersDecisions ? { answersDecisions } : {}), ...(managesAgents ? { managesAgents } : {}) }),
        post: () => canPost(m.later?.scopes ?? scopesOf(m)),
      });
    }),

    reconcilePosting: Effect.fn("Channel.reconcilePosting")({ self: this }, function* (this: ChannelMembers, state: Reconciled, members?: Member[]) {
      yield* this.ch.ownerOnly();
      const changed: string[] = [];
      const all = members ?? (yield* this.ch.fx.members());
      const cut = all.filter((m) => m.active && !m.owner && !m.unverified && state.gone.has(m.pk));
      for (const m of cut) {
        yield* this.ch.request(`/members/${m.pk}`, { method: "DELETE" });
        yield* Effect.ignore(Effect.try({ try: () => this.info.markGone(m.pk), catch: (err) => err }));
        changed.push(m.pk);
      }
      if (cut.length) yield* this.rotation();
      for (let m of all) {
        if (!m.active || m.owner || m.unverified || state.gone.has(m.pk)) continue;
        const folded = state.members.get(m.name);
        if (!folded || folded.pk !== m.pk) continue;
        const nick = m.kind === "human" ? undefined : state.nicknames.get(m.pk);
        if (nick && (m.display ?? null) !== nick.nickname) {
          yield* this.ch.fx.updateNickname(m, nick.nickname);
          changed.push(m.pk);
          m = { ...omit(m, "display"), ...(nick.nickname ? { display: nick.nickname } : {}) };
        }
        const roleSet = state.roleSets.get(m.name);
        if (roleSet && (m.laterRole?.since ?? -1) < roleSet.seq) {
          yield* this.ch.fx.updateRole(m, roleSet.role, roleSet.about, roleSet.seq);
          if (!changed.includes(m.pk)) changed.push(m.pk);
          m = { ...m, laterRole: { role: roleSet.role, ...(roleSet.about !== undefined ? { about: roleSet.about } : {}), since: roleSet.seq } };
        }
        const set = state.scopeSets.get(m.pk);
        if (set && (m.later?.since ?? -1) < set.seq) {
          if (set.persona !== undefined && m.kind === "agent") yield* this.ch.fx.updatePersona(m, set.persona, set.seq);
          else yield* this.ch.fx.updateScopes(m, set.scopes, set.seq);
          if (!changed.includes(m.pk)) changed.push(m.pk);
          continue;
        }
        const want = canPost(folded.scopes);
        if (want === !m.readOnly) continue;
        yield* this.ch.fx.setCanPost(m.pk, want);
        if (!changed.includes(m.pk)) changed.push(m.pk);
      }
      return changed;
    }),

    sayWhoLeft: Effect.fn("Channel.sayWhoLeft")({ self: this }, function* (this: ChannelMembers, pks: readonly string[], since: number) {
      yield* this.ch.ownerOnly();
      if (!pks.length) return 0;
      const { messages } = yield* this.ch.fx.history(since);
      const said = new Map(messages.flatMap((m) => (m.sigOk && m.ev?.op === "member.gone" ? [[m.ev.pk, m.seq]] : [])));
      const members = yield* this.ch.fx.members();
      const left = new Set(leftUnsaid(members, said));
      const late = members.filter((m) => left.has(m.pk) && pks.includes(m.pk)).slice(0, UNSAID_AT_ONCE);
      for (const m of late) yield* this.ch.fx.send(`${m.name} left`, { kind: "event", ev: { op: "member.gone", member: m.name, pk: m.pk, why: "left without saying so" }, cid: `${m.pk}-${m.at}` });
      return late.length;
    }),

    remove: Effect.fn("Channel.remove")({ self: this }, function* (this: ChannelMembers, pk: string) {
      yield* this.ch.ownerOnly();
      let name = `${pk.slice(0, 8)}…`;
      let logged = false;
      yield* Effect.gen({ self: this }, function* () {
        const who = (yield* this.ch.fx.members()).find((m) => m.pk === pk);
        if (who) {
          name = who.name;
          yield* this.ch.fx.send(`removed ${who.name}`, { kind: "event", ev: { op: "member.gone", member: who.name, pk } });
          logged = true;
        }
        yield* this.ch.request(`/members/${pk}`, { method: "DELETE" });
      }).pipe(
        Effect.mapError((err) =>
          err instanceof ChannelGone
            ? err
            : logged
              ? new StillListed({ message: `${name} is logged as removed, but the relay still lists their key (${reasonOf(err)}): remove them again` })
              : new NotRemoved({ message: `${name} wasn't removed: ${reasonOf(err)}. Nothing was changed` }),
        ),
      );
      yield* Effect.ignore(Effect.try({ try: () => this.info.markGone(pk), catch: (err) => err }));
      yield* this.rotation(pk).pipe(
        Effect.mapError((err) =>
          err instanceof ChannelGone
            ? err
            : new KeyNotRenewed({
                message: `removed ${name}, but the channel's key isn't renewed yet (${reasonOf(err)}); the relay keeps the renewal due, and it happens the next time the owner's app or CLI reaches the relay`,
              }),
        ),
      );
    }),

    goneDevices: Effect.fn("Channel.goneDevices")({ self: this }, function* (this: ChannelMembers, list: DeviceList, keeps: Keeps = {}) {
      if (this.ch.isOwner) return [];
      const all = yield* this.ch.fx.members();
      const me = all.find((m) => m.active && !m.unverified && m.pk === this.ch.identity.pk);
      if (me?.kind !== "human" || (me.person ?? me.sponsor?.user) !== list.person) return [];
      const gone: (Member & { why: string })[] = [];
      for (const m of all) {
        const why = m.active && !m.owner && !m.unverified && m.pk !== me.pk ? cutReason(m, list) : null;
        if (why && !(yield* Effect.promise(() => keptOn(m, list, keeps, this.ch.roomId)))) gone.push({ ...m, why });
      }
      for (const m of gone) yield* this.ch.fx.send(`removed ${m.name}: ${m.why}`, { kind: "event", ev: { op: "member.gone", member: m.name, pk: m.pk, why: m.why } });
      return gone;
    }),

    cutDevices: Effect.fn("Channel.cutDevices")({ self: this }, function* (this: ChannelMembers, list: DeviceList, keeps: Keeps = {}) {
      yield* this.ch.ownerOnly();
      const revoked = new Set(list.revoked);
      const cut: (Member & { why: string })[] = [];
      for (const m of yield* this.ch.fx.members()) {
        const live = m.active && !m.owner && !m.unverified;
        const why = live ? cutReason(m, list) : null;
        if (!why) continue;
        const to = yield* Effect.promise(() => keptOn(m, list, keeps, this.ch.roomId));
        if (to) yield* reseal(this.ch, m, { ...omit(m, "active", "readOnly", "unverified", "at"), from: to });
        else cut.push({ ...m, why });
      }
      const dropped = (yield* this.ch.fx.delegations().pipe(Effect.catchCause(() => Effect.succeed([])))).filter((d) => d.person === list.person && revoked.has(d.delegate));
      if (!cut.length && !dropped.length) return cut;
      for (const d of dropped) yield* this.ch.fx.undelegate(d.delegate);
      for (const m of cut) {
        yield* this.ch.fx.send(`removed ${m.name}: ${m.why}`, { kind: "event", ev: { op: "member.gone", member: m.name, pk: m.pk, why: m.why } });
        yield* this.ch.request(`/members/${m.pk}`, { method: "DELETE" });
        yield* Effect.ignore(Effect.try({ try: () => this.info.markGone(m.pk), catch: (err) => err }));
      }
      yield* this.rotation();
      return cut;
    }),

    dropDelegates: Effect.fn("Channel.dropDelegates")({ self: this }, function* (this: ChannelMembers, pks: readonly string[]) {
      yield* this.ch.ownerOnly();
      const listed = new Set((yield* this.ch.fx.delegations()).map((d) => d.delegate));
      const dropped = pks.filter((pk) => listed.has(pk));
      if (!dropped.length) return dropped;
      for (const pk of dropped) yield* this.ch.fx.undelegate(pk);
      yield* this.rotation();
      return dropped;
    }),

    rotate: Effect.fn("Channel.rotate")({ self: this }, function* (this: ChannelMembers) {
      return yield* this.rotation();
    }),

    rotateIfDue: Effect.fn("Channel.rotateIfDue")({ self: this }, function* (this: ChannelMembers) {
      if (!this.ch.isOwner) return false;
      this.info.forgetInfo();
      const info = yield* this.ch.fx.info();
      const legacy = (yield* Effect.promise(() => ownerStatement(this.ch.roomId, info))) === "legacy";
      if (!info.rotate && !legacy) {
        if (stale(info, this.ch.access.keys)) {
          yield* Effect.ignoreCause(this.ch.fx.resealTitle());
          yield* Effect.ignoreCause(this.ch.fx.resealSettings());
        }
        return false;
      }
      yield* this.rotation(undefined, legacy);
      return true;
    }),

    close: Effect.fn("Channel.close")({ self: this }, function* (this: ChannelMembers) {
      yield* this.ch.ownerOnly();
      const { closed } = yield* this.ch.request<{ closed?: unknown }>("/", { method: "DELETE" });
      if (closed !== true) return yield* notTheRelay(this.ch.relay);
    }),
  };

  private saysItLeaves(name: string, pk: string): Effect.Effect<boolean, ChannelGone | NotRemoved, Relay> {
    const stays = (err: MemberRefusal | Refused) => (err instanceof ChannelGone ? err : new NotRemoved({ message: `${name} is still in the channel: ${reasonOf(err)}. Try again in a moment` }));
    return Effect.gen({ self: this }, function* () {
      if (yield* this.isLoggedGone(name, pk, 0)) return true;
      const mine = (yield* this.ch.fx.members()).find((m) => m.pk === pk);
      if (mine?.readOnly) return false;
      const before = yield* this.ch.fx.head();
      yield* this.ch.fx.send("left", { kind: "event", ev: { op: "member.gone", member: name, pk } }).pipe(
        Effect.catch((err) =>
          this.isLoggedGone(name, pk, before).pipe(
            Effect.catch(() => Effect.fail(err)),
            Effect.flatMap((gone) => (gone ? Effect.void : Effect.fail(err))),
          ),
        ),
      );
      return true;
    }).pipe(Effect.mapError(stays));
  }

  private isLoggedGone(name: string, pk: string, since: number): Effect.Effect<boolean, MemberRefusal | Refused, Relay> {
    return this.ch.fx.history(since).pipe(
      Effect.map(({ messages }) => {
        const byOwnerOrSelf = (m: { pk?: string }) => m.pk === pk || m.pk === this.ch.access.ownerPk;
        const last = messages.findLast(
          (m) => m.sigOk && ((m.ev?.op === "member.gone" && m.ev.pk === pk && m.ev.member === name && byOwnerOrSelf(m)) || (m.ev?.op === "member.back" && m.ev.pk === pk)),
        );
        return last?.ev?.op === "member.gone";
      }),
    );
  }

  private rotation(without?: string, restate?: boolean): Effect.Effect<number, Refused, Relay> {
    return Effect.gen({ self: this }, function* () {
      yield* this.ch.ownerOnly();
      const rows = yield* this.ch.fx.memberRows();
      const members = (yield* this.ch.fx.members(rows)).filter((m) => m.active && !m.unverified && m.pk !== without);
      this.info.forgetInfo();
      const { epoch, ownerXpk } = yield* this.ch.fx.info();
      const next = Math.max(epoch, newestEpoch(this.ch.access.keys)) + 1;
      if (!Number.isSafeInteger(next) || this.ch.access.keys[String(next)]) return yield* new Rejected(`the relay named epoch ${epoch}, which can't be the channel's next key: not rotating`);
      if (restate && (!this.ch.identity.xpk || this.ch.identity.xpk !== ownerXpk)) {
        return yield* new Rejected("the relay names another exchange key for this channel's owner than the one held here: not restating");
      }
      const key = newChannelKey();
      const stated = restate ? yield* Effect.promise(() => sign(this.ch.identity, { room: this.ch.roomId, xpk: this.ch.identity.xpk!, v: 2 })) : null;
      const delegates = (yield* this.ch.fx.delegations().pipe(Effect.catchCause(() => Effect.succeed([])))).filter((d) => delegationLive(d));
      const holders: { pk: string; xpk: string }[] = members.map((m) => ({ pk: m.pk, xpk: m.xpk }));
      for (const d of delegates) if (!holders.some((h) => h.pk === d.delegate)) holders.push({ pk: d.delegate, xpk: d.dxpk });
      const { keys, older } = yield* Effect.promise(async () => {
        const wrapped: Record<string, string> = {};
        const prior: Record<string, Record<string, string>> = {};
        for (const h of holders) {
          wrapped[h.pk] = await wrapFor(this.ch.identity, this.ch.roomId, next, h.pk, h.xpk, key);
          if (restate) {
            prior[h.pk] = {};
            for (const [e, k] of Object.entries(this.ch.access.keys)) if (Number(e) < next) prior[h.pk]![e] = await wrapFor(this.ch.identity, this.ch.roomId, e, h.pk, h.xpk, k);
          }
        }
        return { keys: wrapped, older: restate ? prior : undefined };
      });
      yield* this.ch
        .request("/epochs", {
          method: "POST",
          body: JSON.stringify({ epoch: next, keys, ...(older ? { older } : {}), ...(stated ? { owner: { pk: this.ch.identity.pk, xpk: this.ch.identity.xpk!, sig: stated.sig } } : {}) }),
        })
        .pipe(
          Effect.mapError((err) => this.stillListed(err, rows, without)),
          Effect.ensuring(Effect.sync(() => this.info.forgetInfo())),
        );
      this.ch.access = { ...this.ch.access, epoch: next, keys: { ...this.ch.access.keys, [String(next)]: key }, ...(restate ? { signedKeys: true } : {}) };
      this.ch.onAccess?.(this.ch.access);
      this.ch.rotating = true;
      yield* Effect.all([Effect.ignoreCause(this.ch.fx.resealTitle()), Effect.ignoreCause(this.ch.fx.resealSettings()), Effect.ignoreCause(this.ch.fx.resealIcon())]).pipe(
        Effect.ensuring(Effect.sync(() => void (this.ch.rotating = false))),
      );
      return next;
    });
  }

  private stillListed(err: MemberRefusal, rows: readonly MemberRow[], without?: string): MemberRefusal | Rejected {
    const said = err instanceof RelayError ? err.message : "";
    const pk8 = /missing wrapped key for ([\w-]{8})$/.exec(said)?.[1];
    if (!pk8 || !rows.some((r) => r.pk.startsWith(pk8) && (r.pk === without || this.info.removed(r.pk)))) return err;
    return new Rejected(`the relay still lists a key this channel removed (${pk8}…), so it won't take the new key: that's the relay's doing; ask whoever runs it (${said})`);
  }
}

const reasonOf = (err: unknown): string => (err instanceof Unreachable ? (brokenAnswer(err) ? downWhy(err) : "the relay couldn't be reached") : err instanceof Error ? err.message : String(err));

type Cuttable = Pick<MemberInfo, "name" | "person" | "device" | "from" | "sponsor">;

export type Keeps = Readonly<Record<string, DeviceClaim>>;

async function keptOn(m: Cuttable & Pick<Member, "pk" | "kind">, list: DeviceList, keeps: Keeps, roomId: string): Promise<{ pk: string; label: string } | null> {
  if (m.kind === "human" || !m.from || m.sponsor?.user !== list.person || !keeps[m.pk]) return null;
  const got = await checkKeep(keeps[m.pk], roomId, m.pk, m.from.pk, (p) => (p === list.person ? list : undefined));
  return got && got.person === list.person && got.device.as === "computer" ? { pk: got.device.device, label: got.device.label } : null;
}

function reseal(ch: ChannelCore, m: Member, info: MemberInfo & Pick<Member, "pk" | "xpk" | "owner">): Effect.Effect<void, Refused, Relay> {
  const e = ch.access.epoch;
  const key = ch.access.keys[String(e)]!;
  return Effect.gen(function* () {
    const rec = yield* Effect.promise(async () => sealRecord(key, await makeRecord(ch.identity, ch.roomId, info)));
    yield* ch.request(`/members/${m.pk}/record`, { method: "PUT", body: JSON.stringify({ rec, e, post: canPost(m.later?.scopes ?? scopesOf(m)) }) });
  });
}

const quoted = (label: string): string => (label ? ` "${inlineText(label, 60)}"` : "");

export function cutReason(m: Cuttable, list: DeviceList): string | null {
  const revoked = new Set(list.revoked);
  if (m.device?.pk && revoked.has(m.device.pk) && m.person === list.person) return `their ${m.device.as}${quoted(m.device.label)} was forgotten from their devices`;
  if (!m.from || m.sponsor?.user !== list.person) return null;
  const whose = m.sponsor.handle ? `@${m.sponsor.handle}` : inlineText(m.sponsor.name, 60) || "their person";
  if (revoked.has(m.from.pk)) return `${m.name}'s computer${quoted(m.from.label)} was forgotten from ${whose}'s devices`;
  return null;
}
