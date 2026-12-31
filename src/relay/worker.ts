// Cloudflare relay: one SQLite-backed Durable Object per channel.
//
// Sockets use the hibernation API, so a room with idle agents connected is
// evicted from memory and billed nothing; heartbeats are answered by the
// runtime's auto-response without waking it. Each socket remembers which
// member key opened it, so removing a member disconnects exactly them.

import { DurableObject } from "cloudflare:workers";
import * as Layer from "effect/Layer";
import { GONE_WORDS } from "@kiwi/core/gone.ts";
import { CLOSE_CLOSED, CLOSE_REMOVED, CLOSE_UPDATE, PING, PONG, WS_PROTOCOL } from "@kiwi/core/protocol.ts";
import { MUX_PATH, muxSession, refusedCode, type DialRoom } from "./mux.ts";
import { NotFound, Refused, TooMany, UpdateRequired } from "./failures.ts";
import { githubHumanAuth, Human, NO_ONE, type HumanAuth } from "./human.ts";
import { isAdminPath, onAdminHttp, type PeopleAdmin } from "./admin.ts";
import { onStripeHttp, STRIPE_PATH, type StripeBook } from "./stripe.ts";
import { PeopleBook, type Lease, type LeaseAsk, type Person, type PersonRow } from "./people.ts";
import { pageSecret, Policy, policyFrom, type RelayPolicy } from "./policy.ts";
import { edgePage, PAGE_PATH, type PageCache } from "./pages.ts";
import {
  Directory as ChannelLists, // the service; the Durable Object below counts owned channels instead
  holdEntry,
  releasable,
  reserveSlot,
  RoomDb,
  relayConfig,
  authenticateSocket,
  errorResponse,
  checkpointAlarm,
  checkpointDeadline,
  expire,
  forgetRoom,
  requestsGone,
  gateRoom,
  idleExpired,
  missingFingerprint,
  onClientFrame,
  wantsEcho,
  parseRoomPath,
  takesPresence,
  touch,
  wantsReads,
  wantsWatch,
  welcomeFrames,
  wsHeaders,
  type DirectoryEntry,
  type DirectoryUpdate,
  type Effects,
  type Sql,
  type SqlParam,
  leaseTake,
  gone,
} from "./room.ts";
import { corsPreflight, onMailboxHttp, sqlMailboxStore, withCors } from "./mailbox.ts";
import {
  MACHINE_ASKS_PER_MINUTE,
  MACHINE_BOX_TTL_MS,
  MACHINE_UNSEEN_MS,
  frameFromApp,
  frameFromMachine,
  LineMeter,
  lineGone,
  LINES_MAX,
  machineAlarmAt,
  onMachineHttp,
  onPersonHttp,
  personMachine,
  signedMachineRequest,
  signedPersonRequest,
  takeNewerList,
  type MachineBox,
  type MachineStore,
  type PersonMachine,
} from "./machine.ts";
import { bookMoved, bookPerson, onBookHttp, signedBookRequest, vouchingAccount, withClaim, type BookStore, type ListClaim, type StoredSlot } from "./book.ts";
import {
  ACCOUNT_ASKS_PER_MINUTE,
  accountUser,
  earlyNote,
  isAccountPath,
  onAccountHttp,
  sameBranches,
  sameEnrollment,
  sameFresh,
  type AccountNote,
  type AccountStore,
  type FreshRecord,
} from "./account.ts";
import { ENROLL_TTL_MS, type Enrollment } from "@kiwi/core/enroll.ts";
import type { DeviceLink } from "@kiwi/core/devices.ts";
import { allow as allowPerMinute, utcDay } from "./room/limits.ts";
import { makeRelay, onHttp, runRoom, runRoomSync, type Relay } from "./route.ts";
import { GithubApp, githubAppFrom, GithubPush, githubPushFrom } from "./github-app.ts";
import { pusherFrom, type Pusher } from "./push.ts";
import { GITHUB_QUEUE_MAX, GITHUB_QUEUE_TTL_MS, onGithubHttp, type GithubItem, type GithubLink, type GithubRoutes } from "./github.ts";

interface Env {
  CHANNELS: DurableObjectNamespace<Channel>;
  /** One per signed-in person: the channels they own, for the quota on POST /create. */
  OWNERS: DurableObjectNamespace<Owners>;
  /** One per pairing mailbox id: two sealed slots, gone ten minutes after the first write. */
  MAILBOX: DurableObjectNamespace<MailboxBox>;
  /** One per paired computer: who may ask it to act, its sealed asks, and its live socket. */
  MACHINES: DurableObjectNamespace<MachineInbox>;
  PERSON_MACHINES: DurableObjectNamespace<PersonMachines>;
  ACCOUNTS: DurableObjectNamespace<Account>;
  PEOPLE: DurableObjectNamespace<People>;
  STRIPE_WEBHOOK_SECRET?: string;
  /** 20 mailbox writes per minute per client address (computer asks and enrolments). */
  MAILBOX_WRITES: RateLimit;
  /** 60 machine registrations and inbox writes per minute per client address. */
  MACHINE_WRITES: RateLimit;
  MAILBOX_READS: RateLimit;
  ROOM_JOINS: RateLimit;
  ROOM_CREATES: RateLimit;
  /** "off": don't retry a room request the platform refused (to count refusals, e.g. on a canary). */
  KIWI_ROOM_RETRY?: string;
  KIWI_PAGE_KEY?: string;
  REPOS: DurableObjectNamespace<Repos>;
  GITHUB_WEBHOOK_SECRET?: string;
  /** With its secret: channels belong to humans signed in through this GitHub App. */
  GITHUB_APP_CLIENT_ID?: string;
  /** Secret: lets the relay tell its GitHub App's sign-ins from any other app's. */
  GITHUB_APP_CLIENT_SECRET?: string;
  GITHUB_APP_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  APNS_KEY?: string;
  APNS_KEY_ID?: string;
  APNS_TEAM_ID?: string;
  APNS_TOPIC?: string;
  FCM_SERVICE_ACCOUNT?: string;
}

const edgeCache: PageCache = {
  match: (key) => caches.default.match(key),
  put: (key, res) => caches.default.put(key, res),
};

let humanAuth: HumanAuth | null | undefined;
/** One verifier (and its cache of checked tokens) per isolate. */
function human(env: Env): HumanAuth | null {
  // The hosted relay always has sign-in: missing GitHub App settings refuse everyone, never open it up.
  if (humanAuth === undefined) humanAuth = githubHumanAuth({ clientId: env.GITHUB_APP_CLIENT_ID, clientSecret: env.GITHUB_APP_CLIENT_SECRET }) ?? NO_ONE;
  return humanAuth;
}

type Owned = ChannelLists["Service"];
let peopleOf: { env: Env; owned: Owned } | undefined;
const PEOPLE_INDEX = "all";

function stripeBook(env: Env): StripeBook {
  const index = () => env.PEOPLE.get(env.PEOPLE.idFromName(PEOPLE_INDEX));
  return {
    person: (user) => owned(env).person(user),
    setPlan: async (user, plan) => void (await admin(env).set(user, { plan })),
    customer: async (customer) => ((await (await index().fetch("https://people/customer", { method: "POST", body: JSON.stringify({ customer }) })).json()) as { user: string | null }).user,
    linkCustomer: async (customer, user) => void (await index().fetch("https://people/link", { method: "POST", body: JSON.stringify({ customer, user }) })),
    newer: async (customer, at) => ((await (await index().fetch("https://people/newer", { method: "POST", body: JSON.stringify({ customer, at }) })).json()) as { newer: boolean }).newer,
  };
}

function admin(env: Env): PeopleAdmin {
  return {
    people: async () => (await env.PEOPLE.get(env.PEOPLE.idFromName(PEOPLE_INDEX)).fetch("https://people/")).json(),
    summary: async (user) => (await env.OWNERS.get(env.OWNERS.idFromName(user)).fetch("https://owners/summary", { method: "POST", body: JSON.stringify({ user }) })).json(),
    set: async (user, change) => (await env.OWNERS.get(env.OWNERS.idFromName(user)).fetch("https://owners/set", { method: "POST", body: JSON.stringify({ user, change }) })).json(),
  };
}
/**
 * The owned-channel counts rooms read for the quota: each person's Owners object, reached through
 * this isolate's cached fetchers. Built once per isolate, like the verifier above.
 */
function owned(env: Env): Owned {
  if (peopleOf?.env !== env) {
    const at = (user: string) => env.OWNERS.get(env.OWNERS.idFromName(user));
    const post = (user: string, path: string, body: object) => at(user).fetch(`https://owners/${path}`, { method: "POST", body: JSON.stringify(body) });
    peopleOf = {
      env,
      owned: {
        list: async (user) => (await at(user).fetch("https://owners/")).json(),
        reserve: async (user, room, most) => ((await (await post(user, "reserve", { room, most })).json()) as { ok: boolean }).ok,
        release: async (user, room) => void (await post(user, "release", { room })),
        person: async (user) => (await (await post(user, "person", { user })).json()) as Person,
        seen: async (user, login) => void (await post(user, "seen", { user, login })),
        lease: async (user, ask) => (await (await post(user, "lease", { user, ask })).json()) as Lease,
      },
    };
  }
  return peopleOf.owned;
}

export class Channel extends DurableObject<Env> {
  private readonly sql: Sql;
  private readonly policy: RelayPolicy;
  /** What this channel's room runs with: sign-in, policy and the owner's owned-channel count. */
  private readonly relay: Relay;
  private readonly pusher: Pusher | null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = {
      run: (q, ...p) => void ctx.storage.sql.exec(q, ...p.map((v) => (v instanceof Uint8Array ? v.slice().buffer : v))),
      all: <T>(q: string, ...p: SqlParam[]) => ctx.storage.sql.exec(q, ...p).toArray() as T[],
      transaction: <T>(work: () => T): T => ctx.storage.transactionSync(work),
    };
    this.policy = policyFrom(env as unknown as Record<string, string | undefined>);
    this.relay = makeRelay(
      Layer.mergeAll(
        Layer.succeed(Human, human(env)),
        Layer.succeed(Policy, this.policy),
        Layer.succeed(ChannelLists, owned(env)),
        Layer.succeed(GithubApp, githubAppFrom({ appId: env.GITHUB_APP_ID, privateKey: env.GITHUB_APP_PRIVATE_KEY })),
        Layer.succeed(GithubPush, env.GITHUB_WEBHOOK_SECRET ? githubPushFrom() : null),
      ),
    );
    this.pusher = pusherFrom({ apnsKey: env.APNS_KEY, apnsKeyId: env.APNS_KEY_ID, apnsTeamId: env.APNS_TEAM_ID, apnsTopic: env.APNS_TOPIC, fcmServiceAccount: env.FCM_SERVICE_ACCOUNT });
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
  }

  private store(roomId: string): RoomDb {
    return new RoomDb(this.sql, roomId);
  }

  override async fetch(req: Request): Promise<Response> {
    try {
      const url = new URL(req.url);
      const route = parseRoomPath(url.pathname)!;
      // No fingerprint: 426 before this object reads the room.
      const early = missingFingerprint(req.method, route.rest, url);
      if (early) return withCors(errorResponse(early));
      const db = this.store(route.roomId);
      if (route.rest === "/ws") {
        if (db.isLegacy()) {
          await this.apply({ wipe: true });
          return errorResponse(gone());
        }
        if (req.headers.get("upgrade") !== "websocket") return errorResponse(new UpdateRequired({ message: "expected websocket" }));
        const pk = await runRoom(this.relay, db, authenticateSocket(req));
        const { 0: client, 1: server } = new WebSocketPair();
        this.ctx.acceptWebSocket(server);
        const reads = wantsReads(url);
        const watch = wantsWatch(url);
        server.serializeAttachment({
          pk,
          room: route.roomId,
          reads,
          ...(takesPresence(url) && !watch ? {} : { presence: false }),
          ...(wantsEcho(url) ? {} : { echo: false }),
          ...(watch ? { watch } : {}),
        });
        for (const f of runRoomSync(this.relay, db, welcomeFrames(Number(url.searchParams.get("since") ?? 0) || 0, reads, watch))) server.send(f);
        await this.apply({ expireAt: runRoomSync(this.relay, db, touch) ?? undefined });
        return new Response(null, { status: 101, webSocket: client, headers: wsHeaders(req) });
      }
      const { res, fx } = await onHttp(this.relay, db, req, route.rest);
      if (fx) await this.apply(fx);
      return withCors(res);
    } catch (err) {
      return withCors(errorResponse(err));
    }
  }

  override async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer): Promise<void> {
    const { room, pk, echo, watch, docs } = ws.deserializeAttachment() as Attachment;
    const fx = runRoomSync(
      this.relay,
      this.store(room),
      onClientFrame(typeof data === "string" ? data : new TextDecoder().decode(data), pk, echo !== false, { docs: new Set(docs), watch: watch === true }),
    );
    for (const f of [fx.reply ?? []].flat()) send(ws, f);
    await this.apply(fx, ws);
  }

  override async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    try {
      ws.close(code === 1005 ? 1000 : code);
    } catch {
      // Already closed: closing back is only a courtesy.
    }
    const { room } = ws.deserializeAttachment() as { room: string };
    await this.apply({ expireAt: runRoomSync(this.relay, this.store(room), touch) ?? undefined });
  }

  private async apply(fx: Effects, sender?: WebSocket): Promise<void> {
    const sockets = this.ctx.getWebSockets();
    const watching = fx.watch || fx.others ? new Set(sockets.filter(isWatch)) : null;
    for (const ws of sockets) for (const f of (watching?.has(ws) ? fx.watch : undefined) ?? fx.broadcast ?? []) send(ws, f);
    if (fx.others) for (const ws of sockets) if (ws !== sender && !watching?.has(ws)) send(ws, fx.others);
    if (fx.ephemeral) {
      for (const ws of sockets) if (ws !== sender && (ws.deserializeAttachment() as { presence?: boolean } | null)?.presence !== false) send(ws, fx.ephemeral);
    }
    if (fx.follow && sender) {
      const att = sender.deserializeAttachment() as Attachment;
      const docs = (att.docs ?? []).filter((th) => th !== fx.follow?.th);
      sender.serializeAttachment({ ...att, docs: fx.follow.on ? [...docs, fx.follow.th] : docs });
    }
    if (fx.doc) {
      for (const ws of sockets) if (ws !== sender && (ws.deserializeAttachment() as Attachment | null)?.docs?.includes(fx.doc.th)) send(ws, fx.doc.frame);
    }
    if (fx.readers?.length) {
      for (const ws of sockets) {
        if (isWatch(ws) || (ws.deserializeAttachment() as { reads?: boolean } | null)?.reads === false) continue;
        for (const f of fx.readers) send(ws, f);
      }
    }
    if (fx.disconnect) {
      for (const ws of sockets) {
        if ((ws.deserializeAttachment() as { pk?: string } | null)?.pk === fx.disconnect.pk) close(ws, CLOSE_REMOVED, GONE_WORDS[fx.disconnect.how]);
      }
    }
    if (fx.reopen) for (const ws of sockets) close(ws, CLOSE_UPDATE, "update Channels");
    if (fx.push && this.pusher) this.ctx.waitUntil(this.wake(this.pusher, fx.push).catch((e: unknown) => console.error(`wake: ${e instanceof Error ? e.message : "error"}`)));
    if (fx.live && this.pusher) this.ctx.waitUntil(this.liveOut(this.pusher, fx.live).catch((e: unknown) => console.error(`live: ${e instanceof Error ? e.message : "error"}`)));
    if (fx.github?.length) {
      await Promise.allSettled(fx.github.map((l) => this.env.REPOS.get(this.env.REPOS.idFromName(l.repo)).fetch("https://repos/apply", { method: "POST", body: JSON.stringify(l) })));
    }
    // Owned-channel counts are best-effort: a failure there must never stop a close from wiping.
    if (fx.directory?.length) {
      await Promise.allSettled(fx.directory.map((u) => this.env.OWNERS.get(this.env.OWNERS.idFromName(u.user)).fetch("https://owners/apply", { method: "POST", body: JSON.stringify(u) })));
    }
    if (fx.lease) {
      const { user, ask } = fx.lease;
      const got = await owned(this.env)
        .lease(user, ask)
        .catch(() => {
          // The owner's store is out of reach: the room keeps its credit and asks again later.
          return null;
        });
      runRoomSync(this.relay, this.store(ask.room), leaseTake(got, ask.day));
    }
    if (fx.wipe) {
      requestsGone(this.sql);
      // Closing leaves no breadcrumbs: every row and table goes, alarms included.
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
      forgetRoom(this.sql);
      for (const ws of sockets) close(ws, CLOSE_CLOSED, "channel closed");
    } else if (fx.expireAt || fx.checkpointAt !== undefined) {
      const room = this.metaRoom();
      if (fx.expireAt && room) this.store(room).set("expire_at", fx.expireAt);
      await this.arm();
    }
  }

  private async wake(pusher: Pusher, { room, wakes }: NonNullable<Effects["push"]>): Promise<void> {
    const dead = await pusher.send(wakes);
    if (dead.length) this.store(room).dropPushTokens(dead);
  }

  private async liveOut(pusher: Pusher, { room, sends }: NonNullable<Effects["live"]>): Promise<void> {
    const dead = (await pusher.live?.(sends)) ?? [];
    if (dead.length) this.store(room).dropDeadLive(dead);
  }

  async enqueueGithub(roomId: string, item: GithubItem): Promise<boolean> {
    const db = this.store(roomId);
    if (!db.exists() || db.isLegacy()) return false;
    db.enqueueGithub(item.repo, JSON.stringify(item), Date.now(), GITHUB_QUEUE_TTL_MS, GITHUB_QUEUE_MAX);
    return true;
  }

  private metaRoom(): string | undefined {
    return (this.sql.all<{ v: string }>("SELECT v FROM meta WHERE k = 'room'")[0] ?? null)?.v;
  }

  private expiryDeadline(db: RoomDb, now: number): number | null {
    const days = this.policy.expireAfterDays;
    if (!days) return null;
    return Number(db.get("expire_at") ?? 0) || Number(db.get("active") ?? db.get("created") ?? now) + days * 86_400_000;
  }

  private async arm(): Promise<void> {
    const room = this.metaRoom();
    if (!room) return;
    const db = this.store(room);
    const deadlines = [this.expiryDeadline(db, Date.now()), checkpointDeadline(db)].filter((t): t is number => t !== null);
    if (deadlines.length) await this.ctx.storage.setAlarm(Math.min(...deadlines));
  }

  override async alarm(): Promise<void> {
    const room = this.metaRoom();
    if (!room) return;
    const db = this.store(room);
    const now = Date.now();
    if ((checkpointDeadline(db) ?? Number.POSITIVE_INFINITY) <= now) await this.apply(runRoomSync(this.relay, db, checkpointAlarm(this.ctx.getWebSockets().length)));
    const days = this.policy.expireAfterDays;
    const deadline = this.expiryDeadline(db, now);
    if (days && deadline !== null && deadline <= now) {
      if (this.ctx.getWebSockets().length) db.set("expire_at", now + days * 86_400_000);
      else if (runRoomSync(this.relay, db, idleExpired)) return void (await this.apply(runRoomSync(this.relay, db, expire)));
      else db.set("expire_at", Number(db.get("active") ?? now) + days * 86_400_000);
    }
    await this.arm();
  }
}

export class Repos extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS rooms (room TEXT PRIMARY KEY)");
  }

  override async fetch(req: Request): Promise<Response> {
    const sql = this.ctx.storage.sql;
    if (req.method === "POST") {
      const l = (await req.json()) as GithubLink;
      if (l.on) sql.exec("INSERT OR IGNORE INTO rooms (room) VALUES (?)", l.room);
      else sql.exec("DELETE FROM rooms WHERE room = ?", l.room);
      return Response.json({ ok: true });
    }
    return Response.json((sql.exec("SELECT room FROM rooms").toArray() as { room: string }[]).map((r) => r.room));
  }
}

function githubRoutes(env: Env): GithubRoutes {
  const repos = (repo: string) => env.REPOS.get(env.REPOS.idFromName(repo));
  return {
    rooms: async (repo) => (await repos(repo).fetch("https://repos/")).json(),
    enqueue: (room, item) => env.CHANNELS.get(env.CHANNELS.idFromName(room)).enqueueGithub(room, item),
    drop: async (repo, room) => void (await repos(repo).fetch("https://repos/apply", { method: "POST", body: JSON.stringify({ repo, room, on: false }) })),
  };
}

/** One signed-in person's owned channels: room ids and join codes only, for the quota on POST /create. */
export class Owners extends DurableObject<Env> {
  private readonly book: PeopleBook;

  private note(user: string, channels: number): PersonRow {
    const row = this.book.summary(user, utcDay(Date.now()), channels, Date.now());
    const index = this.env.PEOPLE.get(this.env.PEOPLE.idFromName(PEOPLE_INDEX));
    this.ctx.waitUntil(
      index
        .fetch("https://people/note", { method: "POST", body: JSON.stringify(row) })
        .then(() => undefined)
        .catch(() => {
          // The admins' list is a summary: the next lease writes it again.
        }),
    );
    return row;
  }

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS owned (room TEXT PRIMARY KEY, entry TEXT NOT NULL)");
    this.book = new PeopleBook({
      run: (q, ...p) => void ctx.storage.sql.exec(q, ...p),
      all: <T>(q: string, ...p: SqlParam[]) => ctx.storage.sql.exec(q, ...p).toArray() as T[],
      transaction: <T>(work: () => T): T => ctx.storage.transactionSync(work),
    });
  }

  override async fetch(req: Request): Promise<Response> {
    const sql = this.ctx.storage.sql;
    const entries = () => (sql.exec("SELECT entry FROM owned").toArray() as { entry: string }[]).map((r) => JSON.parse(r.entry) as DirectoryEntry);
    const path = new URL(req.url).pathname;
    // One object per person, and no await between the count and the hold: two creates can't both pass.
    if (req.method === "POST" && path === "/reserve") {
      const { room, most } = (await req.json()) as { room: string; most: number };
      const { ok, stale } = reserveSlot(entries(), room, most, Date.now());
      for (const r of stale) sql.exec("DELETE FROM owned WHERE room = ?", r);
      if (ok && !entries().some((e) => e.room === room)) sql.exec("INSERT INTO owned (room, entry) VALUES (?, ?)", room, JSON.stringify(holdEntry(room, Date.now())));
      return Response.json({ ok });
    }
    if (req.method === "POST" && path === "/person") return Response.json(this.book.person(((await req.json()) as { user: string }).user));
    if (req.method === "POST" && path === "/lease") {
      const { user, ask } = (await req.json()) as { user: string; ask: LeaseAsk };
      const got = this.book.lease(user, ask);
      this.note(user, entries().filter((e) => e.owner).length);
      return Response.json(got);
    }
    if (req.method === "POST" && path === "/summary") {
      const { user } = (await req.json()) as { user: string };
      return Response.json(this.book.summary(user, utcDay(Date.now()), entries().filter((e) => e.owner).length, Date.now()));
    }
    if (req.method === "POST" && path === "/seen") {
      const { user, login } = (await req.json()) as { user: string; login: string };
      this.book.setLogin(user, login);
      this.note(user, entries().filter((e) => e.owner).length);
      return Response.json({ ok: true });
    }
    if (req.method === "POST" && path === "/set") {
      const { user, change } = (await req.json()) as { user: string; change: Partial<Person> };
      this.book.setPerson(user, { ...this.book.person(user), ...change });
      return Response.json(this.note(user, entries().filter((e) => e.owner).length));
    }
    if (req.method === "POST" && path === "/release") {
      const { room } = (await req.json()) as { room: string };
      if (releasable(entries().find((e) => e.room === room))) sql.exec("DELETE FROM owned WHERE room = ?", room);
      return Response.json({ ok: true });
    }
    if (req.method === "POST") {
      const u = (await req.json()) as DirectoryUpdate;
      if (u.entry?.owner) sql.exec("INSERT OR REPLACE INTO owned (room, entry) VALUES (?, ?)", u.room, JSON.stringify(u.entry));
      else sql.exec("DELETE FROM owned WHERE room = ?", u.room);
      return Response.json({ ok: true });
    }
    return Response.json(entries());
  }
}

/** Every signed-in person this relay has counted: plan, blocked, today's messages and owned channels, for its admins. */
export class People extends DurableObject<Env> {
  private readonly book: PeopleBook;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.book = new PeopleBook({
      run: (q, ...p) => void ctx.storage.sql.exec(q, ...p),
      all: <T>(q: string, ...p: SqlParam[]) => ctx.storage.sql.exec(q, ...p).toArray() as T[],
    });
  }

  override async fetch(req: Request): Promise<Response> {
    const path = new URL(req.url).pathname;
    if (req.method === "POST" && path === "/customer") return Response.json({ user: this.book.customer(((await req.json()) as { customer: string }).customer) });
    if (req.method === "POST" && path === "/link") {
      const { customer, user } = (await req.json()) as { customer: string; user: string };
      this.book.linkCustomer(customer, user);
      return Response.json({ ok: true });
    }
    if (req.method === "POST" && path === "/newer") {
      const { customer, at } = (await req.json()) as { customer: string; at: number };
      return Response.json({ newer: this.book.newer(customer, at) });
    }
    if (req.method === "POST") {
      this.book.note((await req.json()) as PersonRow);
      return Response.json({ ok: true });
    }
    return Response.json(this.book.people(utcDay(Date.now())));
  }
}

const branchRows = (sql: SqlStorage): DeviceLink[][] => (sql.exec("SELECT links FROM branches ORDER BY n").toArray() as { links: string }[]).map((r) => JSON.parse(r.links) as DeviceLink[]);

function writeBranches(sql: SqlStorage, branches: readonly DeviceLink[][]): void {
  sql.exec("DELETE FROM branches");
  branches.forEach((links, n) => sql.exec("INSERT INTO branches (n, links) VALUES (?, ?)", n, JSON.stringify(links)));
}

/** One paired computer: the person bound to it, its sealed asks for a few minutes, and its daemon's socket. */
export class MachineInbox extends DurableObject<Env> {
  private readonly meters = new WeakMap<WebSocket, { up: LineMeter; down: LineMeter }>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS binding (k INTEGER PRIMARY KEY CHECK (k = 1), person TEXT NOT NULL, mxpk TEXT NOT NULL, cert_at INTEGER NOT NULL, seen_at INTEGER NOT NULL)");
    const columns = ctx.storage.sql.exec("PRAGMA table_info(binding)").toArray();
    if (!columns.some((c) => c.name === "label")) ctx.storage.sql.exec("ALTER TABLE binding ADD COLUMN label TEXT NOT NULL DEFAULT ''");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS floor (k INTEGER PRIMARY KEY CHECK (k = 1), cert_at INTEGER NOT NULL)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS boxes (id TEXT PRIMARY KEY, box TEXT NOT NULL, at INTEGER NOT NULL)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS revoked (k INTEGER PRIMARY KEY CHECK (k = 1))");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS links (k INTEGER PRIMARY KEY CHECK (k = 1), links TEXT NOT NULL)");
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
  }

  private live(): WebSocket[] {
    return this.ctx.getWebSockets("machine");
  }

  private lines(id?: string): WebSocket[] {
    return this.ctx.getWebSockets(id === undefined ? "line" : `line:${id}`).filter((ws) => ws.readyState === WebSocket.OPEN);
  }

  private dropLines(): void {
    for (const ws of this.lines()) close(ws, 4002, "that computer went away");
  }

  private meter(ws: WebSocket): { up: LineMeter; down: LineMeter } {
    const had = this.meters.get(ws) ?? { up: new LineMeter(), down: new LineMeter() };
    this.meters.set(ws, had);
    return had;
  }

  private async schedule(): Promise<void> {
    const sql = this.ctx.storage.sql;
    const oldest = (sql.exec("SELECT MIN(at) AS at FROM boxes").toArray()[0] as { at: number | null } | undefined)?.at ?? null;
    const seen = (sql.exec("SELECT seen_at FROM binding").toArray()[0] as { seen_at: number } | undefined)?.seen_at ?? null;
    const at = machineAlarmAt(oldest, seen);
    const set = await this.ctx.storage.getAlarm();
    if (at === null) await this.ctx.storage.deleteAlarm();
    else if (set === null || at < set) await this.ctx.storage.setAlarm(at);
  }

  private store(): MachineStore {
    const sql = this.ctx.storage.sql;
    return {
      binding: async () => {
        const row = sql.exec("SELECT person, mxpk, label, cert_at, seen_at FROM binding").toArray()[0] as { person: string; mxpk: string; label: string; cert_at: number; seen_at: number } | undefined;
        return row ? { person: row.person, mxpk: row.mxpk, label: row.label, certAt: row.cert_at, seenAt: row.seen_at } : null;
      },
      revoked: async () => sql.exec("SELECT k FROM revoked").toArray().length > 0,
      floor: async () => (sql.exec("SELECT cert_at FROM floor").toArray()[0] as { cert_at: number } | undefined)?.cert_at ?? 0,
      bind: async (mpk, b) => {
        sql.exec("INSERT OR REPLACE INTO binding (k, person, mxpk, label, cert_at, seen_at) VALUES (1, ?, ?, ?, ?, ?)", b.person, b.mxpk, b.label, b.certAt, b.seenAt);
        sql.exec("INSERT INTO floor (k, cert_at) VALUES (1, ?) ON CONFLICT (k) DO UPDATE SET cert_at = MAX(cert_at, excluded.cert_at)", b.certAt);
        await this.schedule();
        await this.env.PERSON_MACHINES.get(this.env.PERSON_MACHINES.idFromName(b.person)).add(mpk);
      },
      seen: async (_mpk, at) => {
        sql.exec("UPDATE binding SET seen_at = ?", at);
        await this.schedule();
      },
      unbind: async () => {
        sql.exec("DELETE FROM binding");
        sql.exec("DELETE FROM boxes");
        sql.exec("DELETE FROM links");
        await this.schedule();
      },
      links: async () => {
        const row = sql.exec("SELECT links FROM links").toArray()[0] as { links: string } | undefined;
        return row ? (JSON.parse(row.links) as unknown[]) : null;
      },
      keepLinks: async (_mpk, links) => {
        if (links) sql.exec("INSERT OR REPLACE INTO links (k, links) VALUES (1, ?)", JSON.stringify(links));
        else sql.exec("DELETE FROM links");
      },
      vouched: async (person) => this.env.PERSON_MACHINES.get(this.env.PERSON_MACHINES.idFromName(person)).vouchedLists(),
      pending: async (_mpk, since) => (sql.exec("SELECT COUNT(*) AS n FROM boxes WHERE at >= ?", since).toArray()[0] as { n: number }).n,
      boxes: async (_mpk, since) => sql.exec("SELECT id, box, at FROM boxes WHERE at >= ? ORDER BY at", since).toArray() as unknown as MachineBox[],
      addBox: async (_mpk, b) => {
        sql.exec("INSERT INTO boxes (id, box, at) VALUES (?, ?, ?)", b.id, b.box, b.at);
        await this.schedule();
      },
      dropBox: async (_mpk, id) => void sql.exec("DELETE FROM boxes WHERE id = ?", id),
      online: () => {
        const since = this.live().map((ws) => (ws.deserializeAttachment() as { since?: number } | null)?.since ?? 0);
        return since.length ? Math.max(...since) : null;
      },
      push: (_mpk, b) => {
        for (const ws of this.live()) send(ws, JSON.stringify({ box: b }));
      },
      close: () => {
        for (const ws of this.live()) close(ws, 4000, "unpaired");
      },
      lines: () => this.lines().length,
      dropLines: () => this.dropLines(),
    };
  }

  async revoke(): Promise<void> {
    const sql = this.ctx.storage.sql;
    sql.exec("INSERT OR IGNORE INTO revoked (k) VALUES (1)");
    sql.exec("DELETE FROM binding");
    sql.exec("DELETE FROM boxes");
    sql.exec("DELETE FROM links");
    this.dropLines();
    for (const ws of this.live()) close(ws, 4000, "unpaired");
    await this.schedule();
  }

  async listed(mpk: string): Promise<{ person: string; machine: PersonMachine; links: DeviceLink[] | null } | null> {
    const store = this.store();
    const b = await store.binding(mpk);
    return b ? { person: b.person, machine: personMachine(mpk, b, store.online(mpk)), links: (await store.links(mpk)) as DeviceLink[] | null } : null;
  }

  async takeList(mpk: string, links: DeviceLink[]): Promise<void> {
    await takeNewerList(this.store(), mpk, links, Date.now());
  }

  override async fetch(req: Request): Promise<Response> {
    const store = this.store();
    try {
      const out = await onMachineHttp(req, store, { perMachine: (key) => allowPerMinute(key, MACHINE_ASKS_PER_MINUTE) });
      if (out instanceof Response) return out;
      if (!out) return withCors(errorResponse(new NotFound({ message: "not found" })));
      const { 0: client, 1: server } = new WebSocketPair();
      if ("line" in out) {
        if (!this.live().length || this.lines().length >= LINES_MAX) return withCors(errorResponse(new TooMany({ message: "that computer can't take another line now" })));
        this.ctx.acceptWebSocket(server, ["line", `line:${out.id}`]);
        server.serializeAttachment({ line: out.id });
        return new Response(null, { status: 101, webSocket: client, headers: wsHeaders(req) });
      }
      this.dropLines();
      for (const old of this.live()) close(old, 4001, "replaced by a newer connection");
      this.ctx.acceptWebSocket(server, ["machine"]);
      server.serializeAttachment({ since: Date.now() });
      for (const b of await store.boxes(out.upgrade, Date.now() - MACHINE_BOX_TTL_MS)) send(server, JSON.stringify({ box: b }));
      return new Response(null, { status: 101, webSocket: client, headers: wsHeaders(req) });
    } catch (err) {
      return withCors(errorResponse(err));
    }
  }

  private newest(): WebSocket | undefined {
    const since = (ws: WebSocket): number => (ws.deserializeAttachment() as { since?: number } | null)?.since ?? 0;
    return this.live()
      .filter((ws) => ws.readyState === WebSocket.OPEN)
      .sort((a, b) => since(b) - since(a))[0];
  }

  override async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer): Promise<void> {
    const raw = typeof data === "string" ? data : new TextDecoder().decode(data);
    const { line } = (ws.deserializeAttachment() ?? {}) as { line?: string };
    if (line !== undefined) {
      const frame = this.meter(ws).up.takes(raw, Date.now()) ? frameFromApp(raw, line) : null;
      const machine = this.newest();
      if (frame === null) close(ws, 4003, "that isn't a frame a line takes");
      else if (machine) send(machine, frame);
      return;
    }
    const said = ws === this.newest() ? frameFromMachine(raw) : null;
    const to = said ? this.lines(said.id)[0] : undefined;
    if (!said || !to) return;
    if (said.frame === null) close(to, 4002, "that computer closed the line");
    else if (this.meter(to).down.takes(said.frame, Date.now())) send(to, said.frame);
    else close(to, 4003, "too much on one line");
  }

  override async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    close(ws, code === 1005 ? 1000 : code, "");
    const { line } = (ws.deserializeAttachment() ?? {}) as { line?: string };
    if (line !== undefined) {
      const machine = this.newest();
      if (machine) send(machine, lineGone(line));
      return;
    }
    if (this.live().some((x) => x !== ws)) return;
    this.dropLines();
    this.ctx.storage.sql.exec("UPDATE binding SET seen_at = ?", Date.now());
    await this.schedule();
  }

  override async alarm(): Promise<void> {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    sql.exec("DELETE FROM boxes WHERE at < ?", now - MACHINE_BOX_TTL_MS);
    if (!this.live().length && sql.exec("DELETE FROM binding WHERE seen_at < ?", now - MACHINE_UNSEEN_MS).rowsWritten) sql.exec("DELETE FROM links");
    await this.schedule();
  }
}

export class PersonMachines extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS machines (mpk TEXT PRIMARY KEY)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS book_links (k INTEGER PRIMARY KEY CHECK (k = 1), links TEXT NOT NULL)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS book_slots (device TEXT PRIMARY KEY, at INTEGER NOT NULL, boxes TEXT NOT NULL)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS told_lists (account TEXT NOT NULL, n INTEGER NOT NULL, links TEXT NOT NULL, PRIMARY KEY (account, n))");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS book_claims (k INTEGER PRIMARY KEY CHECK (k = 1), claims TEXT NOT NULL)");
  }

  private claims(): ListClaim[] {
    const row = this.ctx.storage.sql.exec("SELECT claims FROM book_claims").toArray()[0] as { claims: string } | undefined;
    return row ? (JSON.parse(row.claims) as ListClaim[]) : [];
  }

  async vouchedLists(): Promise<DeviceLink[][]> {
    const rows = this.ctx.storage.sql.exec("SELECT links FROM told_lists WHERE account = ? ORDER BY n", vouchingAccount(this.claims())).toArray() as { links: string }[];
    return rows.map((r) => JSON.parse(r.links) as DeviceLink[]);
  }

  async takeLists(account: string, lists: readonly DeviceLink[][]): Promise<void> {
    const { sql } = this.ctx.storage;
    this.ctx.storage.transactionSync(() => {
      sql.exec("DELETE FROM told_lists WHERE account = ?", account);
      const accounts = this.claims().map((c) => c.account);
      for (const row of sql.exec("SELECT DISTINCT account FROM told_lists").toArray() as { account: string }[])
        if (!accounts.includes(row.account)) sql.exec("DELETE FROM told_lists WHERE account = ?", row.account);
      if (!accounts.includes(account)) return;
      lists.forEach((links, n) => sql.exec("INSERT INTO told_lists (account, n, links) VALUES (?, ?, ?)", account, n, JSON.stringify(links)));
    });
  }

  async claim(claim: ListClaim): Promise<void> {
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO book_claims (k, claims) VALUES (1, ?)", JSON.stringify(withClaim(this.claims(), claim)));
  }

  private books(): BookStore {
    const sql = this.ctx.storage.sql;
    return {
      claims: async () => this.claims(),
      links: async () => {
        const row = sql.exec("SELECT links FROM book_links").toArray()[0] as { links: string } | undefined;
        return row ? (JSON.parse(row.links) as unknown[]) : null;
      },
      slots: async () =>
        (sql.exec("SELECT device, at, boxes FROM book_slots").toArray() as { device: string; at: number; boxes: string }[]).map((r): StoredSlot => ({
          device: r.device,
          at: r.at,
          boxes: JSON.parse(r.boxes) as Record<string, string>,
        })),
      keep: async (_person, was, links, slot, drop) =>
        this.ctx.storage.transactionSync(() => {
          const held = sql.exec("SELECT links FROM book_links").toArray()[0] as { links: string } | undefined;
          const own = sql.exec("SELECT at FROM book_slots WHERE device = ?", slot.device).toArray()[0] as { at: number } | undefined;
          if (bookMoved(held?.links ?? null, was, own?.at ?? null, slot.at)) return false;
          sql.exec("INSERT OR REPLACE INTO book_links (k, links) VALUES (1, ?)", JSON.stringify(links));
          sql.exec("INSERT OR REPLACE INTO book_slots (device, at, boxes) VALUES (?, ?, ?)", slot.device, slot.at, JSON.stringify(slot.boxes));
          for (const device of drop) sql.exec("DELETE FROM book_slots WHERE device = ?", device);
          return true;
        }),
    };
  }

  async add(mpk: string): Promise<void> {
    this.ctx.storage.sql.exec("INSERT OR IGNORE INTO machines (mpk) VALUES (?)", mpk);
  }

  private async listed(person: string): Promise<{ machine: PersonMachine; links: DeviceLink[] | null }[]> {
    const sql = this.ctx.storage.sql;
    const keys = sql
      .exec("SELECT mpk FROM machines")
      .toArray()
      .map((r) => String(r.mpk));
    const listed = await Promise.all(keys.map(async (mpk) => ({ mpk, got: await this.env.MACHINES.get(this.env.MACHINES.idFromName(mpk)).listed(mpk) })));
    for (const { mpk, got } of listed) if (got?.person !== person) sql.exec("DELETE FROM machines WHERE mpk = ?", mpk);
    return listed.flatMap(({ got }) => (got?.person === person ? [{ machine: got.machine, links: got.links }] : []));
  }

  override async fetch(req: Request): Promise<Response> {
    try {
      const store = {
        machines: async (person: string) => (await this.listed(person)).map((l) => l.machine),
        lists: async (person: string) => (await this.listed(person)).flatMap((l) => (l.links ? [l.links] : [])),
        vouched: () => this.vouchedLists(),
      };
      return (await onBookHttp(req, this.books())) ?? (await onPersonHttp(req, store)) ?? withCors(errorResponse(new NotFound({ message: "not found" })));
    } catch (err) {
      return withCors(errorResponse(err));
    }
  }
}

export class Account extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS links (seq INTEGER PRIMARY KEY, link TEXT NOT NULL)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS ask (k INTEGER PRIMARY KEY CHECK (k = 1), rec TEXT NOT NULL)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS branches (n INTEGER PRIMARY KEY, links TEXT NOT NULL)");
    ctx.storage.sql.exec("DROP TABLE IF EXISTS recovery");
    ctx.storage.sql.exec("DROP TABLE IF EXISTS vault");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS fresh (k INTEGER PRIMARY KEY CHECK (k = 1), rec TEXT NOT NULL)");
    ctx.storage.sql.exec("DROP TABLE IF EXISTS move");
    ctx.storage.sql.exec("DROP TABLE IF EXISTS adoptions");
    if (!ctx.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'note'").toArray().length) {
      ctx.storage.sql.exec("CREATE TABLE note (k INTEGER PRIMARY KEY CHECK (k = 1), rec TEXT NOT NULL)");
      const first = ctx.storage.sql.exec("SELECT link FROM links WHERE seq = 1").toArray()[0] as { link: string } | undefined;
      if (first) ctx.storage.sql.exec("INSERT INTO note (k, rec) VALUES (1, ?)", JSON.stringify(earlyNote(JSON.parse(first.link) as DeviceLink)));
    }
  }

  private freshRecord(): FreshRecord | null {
    const row = this.ctx.storage.sql.exec("SELECT rec FROM fresh").toArray()[0] as { rec: string } | undefined;
    return row ? (JSON.parse(row.rec) as FreshRecord) : null;
  }

  private enrollment(): Enrollment | null {
    const row = this.ctx.storage.sql.exec("SELECT rec FROM ask").toArray()[0] as { rec: string } | undefined;
    return row ? (JSON.parse(row.rec) as Enrollment) : null;
  }

  private store(): AccountStore {
    const sql = this.ctx.storage.sql;
    return {
      note: async () => {
        const row = sql.exec("SELECT rec FROM note").toArray()[0] as { rec: string } | undefined;
        return row ? (JSON.parse(row.rec) as AccountNote) : null;
      },
      setNote: async (_user, note) => void sql.exec("INSERT OR REPLACE INTO note (k, rec) VALUES (1, ?)", JSON.stringify(note)),
      claimPerson: (person, claim) => this.env.PERSON_MACHINES.get(this.env.PERSON_MACHINES.idFromName(person)).claim(claim),
      links: async () => (sql.exec("SELECT link FROM links ORDER BY seq").toArray() as { link: string }[]).map((r) => JSON.parse(r.link) as unknown),
      extend: async (_user, from, links) => {
        if ((sql.exec("SELECT COUNT(*) AS n FROM links").toArray()[0] as { n: number }).n !== from) return false;
        links.forEach((l, i) => sql.exec("INSERT INTO links (seq, link) VALUES (?, ?)", from + i + 1, JSON.stringify(l)));
        return true;
      },
      branches: async () => branchRows(sql),
      setBranches: async (_user, next, prev) =>
        this.ctx.storage.transactionSync(() => {
          if (!sameBranches(branchRows(sql), prev)) return false;
          writeBranches(sql, next);
          return true;
        }),
      enrollment: async () => this.enrollment(),
      setEnrollment: async (_user, next, prev) => {
        if (!sameEnrollment(this.enrollment(), prev)) return false;
        if (next) {
          sql.exec("INSERT OR REPLACE INTO ask (k, rec) VALUES (1, ?)", JSON.stringify(next));
          await this.ctx.storage.setAlarm(next.at + ENROLL_TTL_MS);
        } else {
          sql.exec("DELETE FROM ask");
          await this.ctx.storage.deleteAlarm();
        }
        return true;
      },
      revoke: async (keys) => {
        await Promise.all(keys.map((pk) => this.env.MACHINES.get(this.env.MACHINES.idFromName(pk)).revoke()));
      },
      tellComputers: async (keys, links) => {
        await Promise.all(keys.map((pk) => this.env.MACHINES.get(this.env.MACHINES.idFromName(pk)).takeList(pk, links)));
      },
      tellLists: (account, person, lists) => this.env.PERSON_MACHINES.get(this.env.PERSON_MACHINES.idFromName(person)).takeLists(account, lists),
      fresh: async () => this.freshRecord(),
      setFresh: async (_user, next, prev) => {
        if (!sameFresh(this.freshRecord(), prev)) return false;
        sql.exec("INSERT OR REPLACE INTO fresh (k, rec) VALUES (1, ?)", JSON.stringify(next));
        return true;
      },
      startOver: async (_user, start) => {
        const rec = this.freshRecord();
        if (rec?.pending?.id !== start.id) return false;
        this.ctx.storage.transactionSync(() => {
          for (const table of ["links", "branches", "ask"]) sql.exec(`DELETE FROM ${table}`);
          start.links.forEach((l, i) => sql.exec("INSERT INTO links (seq, link) VALUES (?, ?)", i + 1, JSON.stringify(l)));
          sql.exec("INSERT OR REPLACE INTO fresh (k, rec) VALUES (1, ?)", JSON.stringify({ pending: null, lastAt: rec.lastAt }));
        });
        return true;
      },
    };
  }

  async serve(user: string, req: Request): Promise<Response> {
    try {
      const out = await onAccountHttp(req, this.store(), user, { perAccount: (key) => allowPerMinute(key, ACCOUNT_ASKS_PER_MINUTE) });
      return out ?? withCors(errorResponse(new NotFound({ message: "not found" })));
    } catch (err) {
      return withCors(errorResponse(err));
    }
  }

  override async alarm(): Promise<void> {
    const rec = this.enrollment();
    if (rec && rec.at + ENROLL_TTL_MS <= Date.now()) this.ctx.storage.sql.exec("DELETE FROM ask");
  }
}

/** One pairing mailbox: two sealed slots, gone ten minutes after the first write. */
export class MailboxBox extends DurableObject<Env> {
  override async fetch(req: Request): Promise<Response> {
    const storage = this.ctx.storage;
    const sql: Sql = {
      run: (q, ...p) => void storage.sql.exec(q, ...p),
      all: <T>(q: string, ...p: SqlParam[]) => storage.sql.exec(q, ...p).toArray() as T[],
    };
    const store = sqlMailboxStore(sql, {
      expireAt: (at) => storage.setAlarm(at),
      wipe: async () => {
        await storage.deleteAlarm();
        await storage.deleteAll();
      },
    });
    const ip = req.headers.get("cf-connecting-ip");
    const res =
      (await onMailboxHttp(req, store, {
        ip,
        allow: async (key) => (await this.env.MAILBOX_WRITES.limit({ key })).success,
      })) ?? withCors(errorResponse(new NotFound({ message: "not found" })));
    // A write starts the expiry clock even when the alarm below failed to set.
    return res;
  }

  /** The ten minutes are up: leave nothing behind. */
  override async alarm(): Promise<void> {
    await this.ctx.storage.deleteAll();
  }
}

interface Attachment {
  room: string;
  pk: string;
  echo?: boolean;
  watch?: boolean;
  docs?: string[];
}

function isWatch(ws: WebSocket): boolean {
  return (ws.deserializeAttachment() as { watch?: boolean } | null)?.watch === true;
}

function send(ws: WebSocket, f: string): void {
  try {
    ws.send(f);
  } catch {
    // A socket that is closing: one dead peer must not stop the broadcast to the rest.
  }
}

function close(ws: WebSocket, code: number, reason: string): void {
  try {
    ws.close(code, reason);
  } catch {
    // Already closed: the other sockets still get theirs.
  }
}

/**
 * `/v1/mux`: one client socket carrying many room sockets. Each room is opened through this
 * same handler with the client's own path, query and token, so it passes every check a
 * direct room socket does, then its socket is piped to the client.
 */
function muxSocket(req: Request, env: Env): Response {
  if (req.headers.get("upgrade") !== "websocket") return withCors(errorResponse(new UpdateRequired({ message: "expected websocket" })));
  const origin = new URL(req.url).origin;
  const ip = req.headers.get("cf-connecting-ip");
  const dial: DialRoom = async (room, query, auth, on, signal) => {
    const headers = new Headers({ upgrade: "websocket", "sec-websocket-protocol": `${WS_PROTOCOL}, ${auth}` });
    if (ip) headers.set("cf-connecting-ip", ip);
    const res = await relayWorker.fetch(new Request(`${origin}/v1/rooms/${room}/ws${query ? `?${query}` : ""}`, { headers, signal }), env);
    const ws = res.webSocket;
    if (!ws) {
      const why = ((await res.json().catch(() => ({}))) as { error?: string }).error ?? `refused (${res.status})`;
      throw Object.assign(new Error(why), { code: refusedCode(res.status) });
    }
    ws.accept();
    ws.addEventListener("message", (e) => on.frame(typeof e.data === "string" ? e.data : new TextDecoder().decode(e.data as ArrayBuffer)));
    ws.addEventListener("close", (e) => on.closed(e.code, e.reason));
    ws.addEventListener("error", () => on.closed(1006, "the room socket failed"));
    return { send: (f) => ws.send(f), close: (code, reason) => ws.close(code, reason) };
  };
  const { 0: client, 1: server } = new WebSocketPair();
  server.accept();
  const session = muxSession((f) => {
    try {
      server.send(f);
    } catch {
      // The client is gone; close() below tidies up.
    }
  }, dial);
  server.addEventListener("message", (e) => session.message(typeof e.data === "string" ? e.data : new TextDecoder().decode(e.data as ArrayBuffer)));
  server.addEventListener("close", () => session.close());
  server.addEventListener("error", () => session.close());
  return new Response(null, { status: 101, webSocket: client, headers: req.headers.get("sec-websocket-protocol")?.includes(WS_PROTOCOL) ? { "sec-websocket-protocol": WS_PROTOCOL } : {} });
}

const relayWorker = {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === MUX_PATH) return muxSocket(req, env);
    if (url.pathname === "/v1/config") return withCors(relayConfig(human(env), env.GITHUB_APP_CLIENT_ID));
    // The desktop app's renderer isn't served by the relay: /v1/* answers any origin.
    if (req.method === "OPTIONS" && url.pathname.startsWith("/v1/")) return corsPreflight();
    if (url.pathname.startsWith("/v1/mailbox")) {
      // One object per mailbox id; a path without one is a 404, never a wake-up.
      const id = /^\/v1\/mailbox\/([A-Za-z0-9_-]{43})(?:\/(?:a|b))?$/.exec(url.pathname)?.[1];
      if (!id) return withCors(errorResponse(new NotFound({ message: "not found" })));
      const reader = req.headers.get("cf-connecting-ip");
      if (req.method === "GET" && reader && !(await env.MAILBOX_READS.limit({ key: reader })).success) {
        return withCors(errorResponse(new TooMany({ message: "too many pairing reads from this address; try again in a minute" })));
      }
      return env.MAILBOX.get(env.MAILBOX.idFromName(id)).fetch(req);
    }
    if (url.pathname.startsWith("/v1/machine/")) {
      const writing = req.method === "PUT" || req.method === "POST";
      const ip = req.headers.get("cf-connecting-ip");
      if (writing && ip && !(await env.MACHINE_WRITES.limit({ key: ip })).success) {
        return withCors(errorResponse(new TooMany({ message: "too many machine requests from this address; try again in a few minutes" })));
      }
      const copy = writing ? req.clone() : req;
      const signed = await signedMachineRequest(copy, Date.now());
      if (!signed) return withCors(errorResponse(new NotFound({ message: "not found" })));
      if (signed instanceof Response) return signed;
      return env.MACHINES.get(env.MACHINES.idFromName(signed.mpk)).fetch(req);
    }
    if (url.pathname === STRIPE_PATH) return (await onStripeHttp(req, env.STRIPE_WEBHOOK_SECRET, stripeBook(env)))!;
    if (isAdminPath(url.pathname)) return (await onAdminHttp(req, human(env), policyFrom(env as unknown as Record<string, string | undefined>), admin(env)))!;
    if (isAccountPath(url.pathname)) {
      const ip = req.headers.get("cf-connecting-ip");
      if ((req.method === "PUT" || req.method === "POST") && ip && !(await env.MACHINE_WRITES.limit({ key: `account:${ip}` })).success) {
        return withCors(errorResponse(new TooMany({ message: "too many account requests from this address; try again in a few minutes" })));
      }
      const user = await accountUser(req, human(env));
      if (user instanceof Response) return user;
      return env.ACCOUNTS.get(env.ACCOUNTS.idFromName(user)).serve(user, req);
    }
    const bookOf = bookPerson(url.pathname);
    if (bookOf) {
      const ip = req.headers.get("cf-connecting-ip");
      if (req.method === "PUT" && ip && !(await env.MACHINE_WRITES.limit({ key: `book:${ip}` })).success) {
        return withCors(errorResponse(new TooMany({ message: "too many channel book writes from this address; try again in a few minutes" })));
      }
      const refused = await signedBookRequest(req.method === "PUT" ? req.clone() : req, Date.now());
      if (refused) return refused;
      return env.PERSON_MACHINES.get(env.PERSON_MACHINES.idFromName(bookOf)).fetch(req);
    }
    if (url.pathname.startsWith("/v1/person/")) {
      const signed = await signedPersonRequest(req, Date.now());
      if (signed === null) return withCors(errorResponse(new NotFound({ message: "not found" })));
      if (signed instanceof Response) return signed;
      return env.PERSON_MACHINES.get(env.PERSON_MACHINES.idFromName(signed.pk)).fetch(req);
    }
    const github = await onGithubHttp(req, env.GITHUB_WEBHOOK_SECRET, githubRoutes(env));
    if (github) return github;
    const route = parseRoomPath(url.pathname);
    if (!route) return withCors(errorResponse(new NotFound({ message: "not found" })));
    // No fingerprint: 426 before the room's object is woken.
    const early = missingFingerprint(req.method, route.rest, url);
    if (early) return withCors(errorResponse(early));
    const gate = await gateRoom(req, route.roomId, route.rest);
    if (gate instanceof Response) return withCors(gate);
    const ip = req.headers.get("cf-connecting-ip");
    if (gate.open && ip && !(await env.ROOM_JOINS.limit({ key: ip })).success) {
      return withCors(errorResponse(new TooMany({ message: "too many join requests from this address; try again in a minute" })));
    }
    if (req.method === "POST" && route.rest === "/create" && ip && !(await env.ROOM_CREATES.limit({ key: ip })).success) {
      return withCors(errorResponse(new TooMany({ message: "too many channels made from this address; try again in a few minutes" })));
    }
    if (PAGE_PATH.test(route.rest)) return withCors(await edgePage(req, route.roomId, route.rest, pageSecret(env.KIWI_PAGE_KEY), edgeCache, () => toRoom(env, route.roomId, req), Date.now()));
    return toRoom(env, route.roomId, req);
  },
} satisfies ExportedHandler<Env> & { fetch(req: Request, env: Env): Promise<Response> };

export default relayWorker;

/**
 * Forward a request to its room's Durable Object. The platform can refuse one
 * (an object restarting after a deploy, an overloaded one): say so in the logs,
 * retry a read once when the platform marks the error retryable, and answer a
 * clean 503 instead of an opaque platform error.
 */
async function toRoom(env: Env, roomId: string, req: Request): Promise<Response> {
  const stub = () => env.CHANNELS.get(env.CHANNELS.idFromName(roomId));
  const read = req.method === "GET" || req.method === "HEAD";
  try {
    return withCors(await stub().fetch(req));
  } catch (err) {
    const busy = read
      ? new Refused({ status: 503, message: "the channel is busy or restarting; try again in a moment", tag: "Internal" })
      : new Refused({ status: 503, message: "the channel is busy or restarting, and this may have gone through: look before you send it again", tag: "Internal" });
    if (req.signal.aborted) return withCors(errorResponse(busy));
    const e = err as Error & { retryable?: boolean; overloaded?: boolean };
    // No room id or path in the log: only what went wrong.
    console.error(JSON.stringify({ at: "room-stub", method: req.method, retryable: !!e.retryable, overloaded: !!e.overloaded, error: e.message }));
    // KIWI_ROOM_RETRY=off turns the retry off (to count refusals as they happen, e.g. on a canary).
    if (read && e.retryable && !e.overloaded && env.KIWI_ROOM_RETRY !== "off") {
      try {
        return withCors(await stub().fetch(req));
      } catch (again) {
        if (!req.signal.aborted) console.error(JSON.stringify({ at: "room-stub-retry", method: req.method, error: (again as Error).message }));
      }
    }
    return withCors(errorResponse(busy));
  }
}
