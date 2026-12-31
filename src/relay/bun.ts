// Self-hosted relay on Bun: same protocol as the Cloudflare relay, one SQLite
// file per room, created only when the room is and deleted when it closes.
// It can also serve the static site (site/), as the Worker does.
// Usage: bun src/relay/bun.ts --help

import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import type { ServerWebSocket } from "bun";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import { GONE_WORDS } from "@kiwi/core/gone.ts";
import { CLOSE_CLOSED, CLOSE_REMOVED, CLOSE_UPDATE, MAX_BLOB_BYTES, PING, PONG, WS_PROTOCOL } from "@kiwi/core/protocol.ts";
import { NotFound, UpdateRequired } from "./failures.ts";
import { clockLayer, MAX_REQUEST_BYTES, MAX_SNAPSHOT_REQUEST_BYTES } from "./http.ts";
import { devHostOk, devHumanAuth, devRequestOk, githubHumanAuth, Human, HUMAN_HEADER, type HumanAuth } from "./human.ts";
import { MAILBOX_TTL_MS } from "@kiwi/core/mailbox.ts";
import { corsPreflight, onMailboxHttp, withCors, type MailboxStore } from "./mailbox.ts";
import {
  ACCOUNT_ASKS_PER_MINUTE,
  accountUser,
  isAccountPath,
  earlyNote,
  onAccountHttp,
  sameBranches,
  sameEnrollment,
  sameFresh,
  type AccountNote,
  type AccountStore,
  type FreshRecord,
} from "./account.ts";
import { ENROLL_TTL_MS, type Enrollment } from "@kiwi/core/enroll.ts";
import {
  frameFromApp,
  frameFromMachine,
  LineMeter,
  lineGone,
  LINES_MAX,
  MACHINE_ASKS_PER_MINUTE,
  MACHINE_BOX_TTL_MS,
  MACHINE_UNSEEN_MS,
  MACHINE_WRITES_PER_ADDRESS,
  onMachineHttp,
  onPersonHttp,
  personMachine,
  takeNewerList,
  type MachineBinding,
  type MachineBox,
  type MachineStore,
  type PersonMachinesStore,
} from "./machine.ts";
import { allow as allowPerMinute, utcDay } from "./room/limits.ts";
import { clientAddress, parseTrustProxy, trustProxyFromArgs, trustProxyHint, trustsAProxy, untrustedProxy, writeAllowed, type TrustProxy } from "./address.ts";
import { onAdminHttp, type PeopleAdmin } from "./admin.ts";
import { onStripeHttp, type StripeBook } from "./stripe.ts";
import type { DeviceLink } from "@kiwi/core/devices.ts";
import { bookMoved, onBookHttp, vouchingAccount, withClaim, type BookStore, type ListClaim, type StoredSlot } from "./book.ts";
import { PeopleBook, type LeaseAsk } from "./people.ts";
import { Policy, policyFrom, type RelayPolicy, type RoomPolicy } from "./policy.ts";
import {
  Directory,
  forgetRoom,
  requestsGone,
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
  type Effects,
  type Sql,
  type SqlParam,
  leaseTake,
  gone,
} from "./room.ts";
import { makeRelay, onHttp, runRoom, runRoomSync } from "./route.ts";
import { MUX_PATH, muxSession, refusedCode, type DialRoom, type MuxSession } from "./mux.ts";
import { GITHUB_QUEUE_MAX, GITHUB_QUEUE_TTL_MS, onGithubHttp, type GithubRoutes } from "./github.ts";
import { GithubApp, githubAppFrom, GithubPush, githubPushFrom, type GithubAppApi, type PushCheck } from "./github-app.ts";
import { pushConfigFrom, pusherFrom, type Pusher } from "./push.ts";
import { edgePage, PAGE_CACHE_SECONDS, PAGE_PATH, type PageCache } from "./pages.ts";

// A mux's room is a real room socket on this same server, so every check a room socket
// gets (signature, membership, limits) runs unchanged.
export const dialRoomAt =
  (address: () => string): DialRoom =>
  (room, query, auth, on, signal) =>
    new Promise((resolve) => {
      const at = `${address()}/v1/rooms/${room}/ws${query ? `?${query}` : ""}`;
      const ws = new WebSocket(`ws://${at}`, [WS_PROTOCOL, auth]);
      signal.addEventListener("abort", () => ws.close());
      let opened = false;
      ws.onopen = () => {
        opened = true;
        resolve({ send: (f) => ws.readyState === WebSocket.OPEN && ws.send(f), close: (code, reason) => ws.close(code, reason) });
      };
      ws.onmessage = (e) => on.frame(typeof e.data === "string" ? e.data : new TextDecoder().decode(e.data as ArrayBuffer));
      ws.onclose = (e) => {
        if (opened) return on.closed(e.code, e.reason);
        if (signal.aborted) return;
        // The upgrade was refused: ask the same path over HTTP to learn why.
        fetch(`http://${at}`, { headers: { authorization: `Bearer ${auth}` }, signal })
          .then(async (r) => on.closed(r.status === 426 ? 4500 : refusedCode(r.status), ((await r.json().catch(() => ({}))) as { error?: string }).error ?? `refused (${r.status})`))
          .catch(() => on.closed(4500, "the room didn't open"));
      };
    });

interface SocketData {
  machine?: string;
  line?: { mpk: string; id: string; meter: LineMeter; back: LineMeter };
  /** A /v1/mux connection: its rooms are loopback room sockets, piped. */
  mux?: MuxSession;
  roomId: string;
  pk: string;
  since: number;
  presence: boolean;
  reads: boolean;
  echo: boolean;
  watch: boolean;
  devLimits?: boolean;
  docs?: Set<string>;
}

interface MachineRow {
  person: string;
  mxpk: string;
  label: string;
  cert_at: number;
  seen_at: number;
}

const bindingOf = (r: MachineRow): MachineBinding => ({ person: r.person, mxpk: r.mxpk, label: r.label, certAt: r.cert_at, seenAt: r.seen_at });

/** The static site's files. */
export interface WebApp {
  dir: string;
}

export function startRelay(
  opts: {
    port?: number;
    hostname?: string;
    dataDir?: string;
    human?: HumanAuth | null;
    stripeWebhookSecret?: string;
    policy?: RelayPolicy;
    web?: WebApp | null;
    now?: () => number;
    trustProxy?: TrustProxy;
    githubSecret?: string | null;
    githubApp?: GithubAppApi | null;
    githubPush?: PushCheck | null;
    pusher?: Pusher | null;
    devNoRateLimits?: boolean;
  } = {},
) {
  if (opts.devNoRateLimits && !devHostOk(opts.hostname)) throw new Error("devNoRateLimits needs hostname 127.0.0.1 (or localhost)");
  const human = opts.human ?? null;
  // Settings come from the caller, or else from the environment, the same keys the Worker reads.
  const policy: RoomPolicy = { ...(opts.policy ?? policyFrom(process.env)), noRateLimits: false };
  const trustProxy: TrustProxy = Array.isArray(opts.trustProxy) ? parseTrustProxy(opts.trustProxy) : opts.trustProxy === true;
  if ((human?.dev || opts.devNoRateLimits) && trustsAProxy(trustProxy)) throw new Error("dev sign-in and devNoRateLimits can't go with trustProxy: a proxy in front passes other people's requests on");
  const web = opts.web ? webApp(opts.web) : null;
  const dataDir = opts.dataDir ?? ".relay-data";
  // Rooms hold ciphertext, member keys and join codes: only the relay's own user reads them.
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const dbs = new Map<string, Database>();
  const sqls = new Map<string, Sql>();
  const versions = new Map<string, number>();
  const sockets = new Map<string, Set<ServerWebSocket<SocketData>>>();
  const file = (roomId: string) => join(dataDir, `${roomId}.sqlite`);
  // Signed-in people's owned channels (room ids and join codes only): the quota on POST /create.
  const people = new Database(join(dataDir, "people.sqlite"), { create: true });
  people.transaction(() => {
    people.run("CREATE TABLE IF NOT EXISTS owned (user TEXT NOT NULL, room TEXT NOT NULL, entry TEXT NOT NULL, PRIMARY KEY (user, room))");
    // One-time pairing mailboxes (src/relay/mailbox.ts): id-hashed, sealed
    // boxes the relay can't read. Expired rows are deleted on read and below.
    people.run("CREATE TABLE IF NOT EXISTS mailboxes (id TEXT PRIMARY KEY, rec TEXT NOT NULL)");
    people.run("CREATE TABLE IF NOT EXISTS github_routes (repo TEXT NOT NULL, room TEXT NOT NULL, PRIMARY KEY (repo, room))");
    people.run("CREATE TABLE IF NOT EXISTS machines (mpk TEXT PRIMARY KEY, person TEXT NOT NULL, mxpk TEXT NOT NULL, cert_at INTEGER NOT NULL, seen_at INTEGER NOT NULL)");
    if (!(people.query("PRAGMA table_info(machines)").all() as { name: string }[]).some((c) => c.name === "label")) people.run("ALTER TABLE machines ADD COLUMN label TEXT NOT NULL DEFAULT ''");
    people.run("CREATE INDEX IF NOT EXISTS machines_person ON machines (person)");
    people.run("CREATE TABLE IF NOT EXISTS machine_floors (mpk TEXT PRIMARY KEY, cert_at INTEGER NOT NULL)");
    people.run("CREATE TABLE IF NOT EXISTS machine_boxes (mpk TEXT NOT NULL, id TEXT NOT NULL, box TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (mpk, id))");
    people.run("CREATE TABLE IF NOT EXISTS revoked_keys (pk TEXT PRIMARY KEY)");
    people.run("CREATE TABLE IF NOT EXISTS machine_links (mpk TEXT PRIMARY KEY, links TEXT NOT NULL)");
    people.run("CREATE TABLE IF NOT EXISTS person_lists (person TEXT NOT NULL, account TEXT NOT NULL, n INTEGER NOT NULL, links TEXT NOT NULL, PRIMARY KEY (person, account, n))");
    people.run("CREATE TABLE IF NOT EXISTS account_links (user TEXT NOT NULL, seq INTEGER NOT NULL, link TEXT NOT NULL, PRIMARY KEY (user, seq))");
    people.run("CREATE TABLE IF NOT EXISTS account_branches (user TEXT NOT NULL, n INTEGER NOT NULL, links TEXT NOT NULL, PRIMARY KEY (user, n))");
    people.run("DROP TABLE IF EXISTS account_recovery");
    people.run("DROP TABLE IF EXISTS account_vaults");
    people.run("CREATE TABLE IF NOT EXISTS account_asks (user TEXT PRIMARY KEY, rec TEXT NOT NULL, at INTEGER NOT NULL)");
    people.run("CREATE TABLE IF NOT EXISTS account_fresh (user TEXT PRIMARY KEY, rec TEXT NOT NULL)");
    people.run("CREATE TABLE IF NOT EXISTS book_links (person TEXT PRIMARY KEY, links TEXT NOT NULL)");
    people.run("CREATE TABLE IF NOT EXISTS book_slots (person TEXT NOT NULL, device TEXT NOT NULL, at INTEGER NOT NULL, boxes TEXT NOT NULL, PRIMARY KEY (person, device))");
    people.run("CREATE TABLE IF NOT EXISTS book_claims (person TEXT PRIMARY KEY, claims TEXT NOT NULL)");
    if (!people.query("SELECT 1 FROM sqlite_master WHERE name = 'account_notes'").get()) {
      people.run("CREATE TABLE account_notes (user TEXT PRIMARY KEY, note TEXT NOT NULL)");
      for (const r of people.query("SELECT user, link FROM account_links WHERE seq = 1").all() as { user: string; link: string }[]) {
        people.query("INSERT INTO account_notes (user, note) VALUES (?, ?)").run(r.user, JSON.stringify(earlyNote(JSON.parse(r.link) as DeviceLink)));
      }
    }
    people.run("DROP TABLE IF EXISTS account_moves");
    people.run("DROP TABLE IF EXISTS account_adoptions");
  })();
  const machineSockets = new Map<string, { ws: ServerWebSocket<SocketData>; since: number }>();
  const lineSockets = new Map<string, Map<string, ServerWebSocket<SocketData>>>();
  const dropLines = (mpk: string) => {
    for (const ws of [...(lineSockets.get(mpk)?.values() ?? [])]) ws.close(4002, "that computer went away");
  };
  const onMachineFrame = (mpk: string, ws: ServerWebSocket<SocketData>, raw: string) => {
    const said = frameFromMachine(raw);
    const to = said && machineSockets.get(mpk)?.ws === ws ? lineSockets.get(mpk)?.get(said.id) : undefined;
    if (!said || !to) return;
    if (said.frame === null) return void to.close(4002, "that computer closed the line");
    if (to.data.line!.back.takes(raw, clock())) to.send(said.frame);
    else to.close(4003, "too much on one line");
  };
  const instance = crypto.randomUUID();
  const claimsOf = (person: string): ListClaim[] => {
    const row = people.query("SELECT claims FROM book_claims WHERE person = ?").get(person) as { claims: string } | null;
    return row ? (JSON.parse(row.claims) as ListClaim[]) : [];
  };
  const vouchedLists = (person: string): DeviceLink[][] =>
    (people.query("SELECT links FROM person_lists WHERE person = ? AND account = ? ORDER BY n").all(person, vouchingAccount(claimsOf(person))) as { links: string }[]).map(
      (r) => JSON.parse(r.links) as DeviceLink[],
    );
  const machines: MachineStore = {
    binding: async (mpk) => {
      const row = people.query("SELECT person, mxpk, label, cert_at, seen_at FROM machines WHERE mpk = ?").get(mpk) as MachineRow | null;
      return row ? bindingOf(row) : null;
    },
    revoked: async (mpk) => people.query("SELECT 1 FROM revoked_keys WHERE pk = ?").get(mpk) !== null,
    floor: async (mpk) => (people.query("SELECT cert_at FROM machine_floors WHERE mpk = ?").get(mpk) as { cert_at: number } | null)?.cert_at ?? 0,
    bind: async (mpk, b) => {
      people.query("INSERT OR REPLACE INTO machines (mpk, person, mxpk, label, cert_at, seen_at) VALUES (?, ?, ?, ?, ?, ?)").run(mpk, b.person, b.mxpk, b.label, b.certAt, b.seenAt);
      people.query("INSERT INTO machine_floors (mpk, cert_at) VALUES (?, ?) ON CONFLICT (mpk) DO UPDATE SET cert_at = MAX(cert_at, excluded.cert_at)").run(mpk, b.certAt);
    },
    seen: async (mpk, at) => void people.query("UPDATE machines SET seen_at = ? WHERE mpk = ?").run(at, mpk),
    unbind: async (mpk) => {
      people.query("DELETE FROM machines WHERE mpk = ?").run(mpk);
      people.query("DELETE FROM machine_boxes WHERE mpk = ?").run(mpk);
      people.query("DELETE FROM machine_links WHERE mpk = ?").run(mpk);
    },
    links: async (mpk) => {
      const row = people.query("SELECT links FROM machine_links WHERE mpk = ?").get(mpk) as { links: string } | null;
      return row ? (JSON.parse(row.links) as unknown[]) : null;
    },
    keepLinks: async (mpk, links) => {
      if (links) people.query("INSERT OR REPLACE INTO machine_links (mpk, links) VALUES (?, ?)").run(mpk, JSON.stringify(links));
      else people.query("DELETE FROM machine_links WHERE mpk = ?").run(mpk);
    },
    vouched: async (person) => vouchedLists(person),
    pending: async (mpk, since) => (people.query("SELECT COUNT(*) AS n FROM machine_boxes WHERE mpk = ? AND at >= ?").get(mpk, since) as { n: number }).n,
    boxes: async (mpk, since) => people.query("SELECT id, box, at FROM machine_boxes WHERE mpk = ? AND at >= ? ORDER BY at").all(mpk, since) as MachineBox[],
    addBox: async (mpk, b) => void people.query("INSERT INTO machine_boxes (mpk, id, box, at) VALUES (?, ?, ?, ?)").run(mpk, b.id, b.box, b.at),
    dropBox: async (mpk, id) => void people.query("DELETE FROM machine_boxes WHERE mpk = ? AND id = ?").run(mpk, id),
    online: (mpk) => machineSockets.get(mpk)?.since ?? null,
    push: (mpk, b) => void machineSockets.get(mpk)?.ws.send(JSON.stringify({ box: b })),
    close: (mpk) => {
      machineSockets.get(mpk)?.ws.close(4000, "unpaired");
      machineSockets.delete(mpk);
      dropLines(mpk);
    },
    lines: (mpk) => lineSockets.get(mpk)?.size ?? 0,
    dropLines,
  };
  const books: BookStore = {
    claims: async (person) => claimsOf(person),
    links: async (person) => {
      const row = people.query("SELECT links FROM book_links WHERE person = ?").get(person) as { links: string } | null;
      return row ? (JSON.parse(row.links) as unknown[]) : null;
    },
    slots: async (person) =>
      (people.query("SELECT device, at, boxes FROM book_slots WHERE person = ?").all(person) as { device: string; at: number; boxes: string }[]).map((r): StoredSlot => ({
        device: r.device,
        at: r.at,
        boxes: JSON.parse(r.boxes) as Record<string, string>,
      })),
    keep: async (person, was, links, slot, drop) =>
      people.transaction(() => {
        const held = people.query("SELECT links FROM book_links WHERE person = ?").get(person) as { links: string } | null;
        const own = people.query("SELECT at FROM book_slots WHERE person = ? AND device = ?").get(person, slot.device) as { at: number } | null;
        if (bookMoved(held?.links ?? null, was, own?.at ?? null, slot.at)) return false;
        people.query("INSERT OR REPLACE INTO book_links (person, links) VALUES (?, ?)").run(person, JSON.stringify(links));
        people.query("INSERT OR REPLACE INTO book_slots (person, device, at, boxes) VALUES (?, ?, ?, ?)").run(person, slot.device, slot.at, JSON.stringify(slot.boxes));
        for (const device of drop) people.query("DELETE FROM book_slots WHERE person = ? AND device = ?").run(person, device);
        return true;
      })(),
  };
  const personMachines: PersonMachinesStore = {
    machines: async (person) =>
      (people.query("SELECT mpk, person, mxpk, label, cert_at, seen_at FROM machines WHERE person = ?").all(person) as (MachineRow & { mpk: string })[]).map((r) =>
        personMachine(r.mpk, bindingOf(r), machineSockets.get(r.mpk)?.since ?? null),
      ),
    lists: async (person) =>
      (people.query("SELECT l.links FROM machine_links l JOIN machines m ON m.mpk = l.mpk WHERE m.person = ?").all(person) as { links: string }[]).map((r) => JSON.parse(r.links) as DeviceLink[]),
    vouched: async (person) => vouchedLists(person),
  };
  const enrollmentOf = (user: string): Enrollment | null => {
    const row = people.query("SELECT rec FROM account_asks WHERE user = ?").get(user) as { rec: string } | null;
    return row ? (JSON.parse(row.rec) as Enrollment) : null;
  };
  const freshOf = (user: string): FreshRecord | null => {
    const row = people.query("SELECT rec FROM account_fresh WHERE user = ?").get(user) as { rec: string } | null;
    return row ? (JSON.parse(row.rec) as FreshRecord) : null;
  };
  const branchesOf = (user: string): DeviceLink[][] =>
    (people.query("SELECT links FROM account_branches WHERE user = ? ORDER BY n").all(user) as { links: string }[]).map((r) => JSON.parse(r.links) as DeviceLink[]);
  const accounts: AccountStore = {
    branches: async (user) => branchesOf(user),
    setBranches: async (user, next, prev) =>
      people.transaction(() => {
        if (!sameBranches(branchesOf(user), prev)) return false;
        people.query("DELETE FROM account_branches WHERE user = ?").run(user);
        next.forEach((links, n) => people.query("INSERT INTO account_branches (user, n, links) VALUES (?, ?, ?)").run(user, n, JSON.stringify(links)));
        return true;
      })(),
    note: async (user) => {
      const row = people.query("SELECT note FROM account_notes WHERE user = ?").get(user) as { note: string } | null;
      return row ? (JSON.parse(row.note) as AccountNote) : null;
    },
    setNote: async (user, note) => void people.query("INSERT OR REPLACE INTO account_notes (user, note) VALUES (?, ?)").run(user, JSON.stringify(note)),
    claimPerson: async (person, claim) => void people.query("INSERT OR REPLACE INTO book_claims (person, claims) VALUES (?, ?)").run(person, JSON.stringify(withClaim(claimsOf(person), claim))),
    links: async (user) => (people.query("SELECT link FROM account_links WHERE user = ? ORDER BY seq").all(user) as { link: string }[]).map((r) => JSON.parse(r.link) as unknown),
    extend: async (user, from, links) =>
      people.transaction(() => {
        if ((people.query("SELECT COUNT(*) AS n FROM account_links WHERE user = ?").get(user) as { n: number }).n !== from) return false;
        links.forEach((l, i) => people.query("INSERT INTO account_links (user, seq, link) VALUES (?, ?, ?)").run(user, from + i + 1, JSON.stringify(l)));
        return true;
      })(),
    enrollment: async (user) => enrollmentOf(user),
    setEnrollment: async (user, next, prev) => {
      if (!sameEnrollment(enrollmentOf(user), prev)) return false;
      if (next) people.query("INSERT OR REPLACE INTO account_asks (user, rec, at) VALUES (?, ?, ?)").run(user, JSON.stringify(next), next.at);
      else people.query("DELETE FROM account_asks WHERE user = ?").run(user);
      return true;
    },
    revoke: async (keys) => {
      for (const pk of keys) {
        people.query("INSERT OR IGNORE INTO revoked_keys (pk) VALUES (?)").run(pk);
        await machines.unbind(pk);
        machines.close(pk);
      }
    },
    tellComputers: async (keys, links) => {
      for (const pk of keys) await takeNewerList(machines, pk, links, Date.now());
    },
    tellLists: async (account, person, lists) =>
      people.transaction(() => {
        people.query("DELETE FROM person_lists WHERE person = ? AND account = ?").run(person, account);
        const accounts = claimsOf(person).map((c) => c.account);
        for (const row of people.query("SELECT DISTINCT account FROM person_lists WHERE person = ?").all(person) as { account: string }[])
          if (!accounts.includes(row.account)) people.query("DELETE FROM person_lists WHERE person = ? AND account = ?").run(person, row.account);
        if (!accounts.includes(account)) return;
        lists.forEach((links, n) => people.query("INSERT INTO person_lists (person, account, n, links) VALUES (?, ?, ?, ?)").run(person, account, n, JSON.stringify(links)));
      })(),
    fresh: async (user) => freshOf(user),
    setFresh: async (user, next, prev) => {
      if (!sameFresh(freshOf(user), prev)) return false;
      people.query("INSERT OR REPLACE INTO account_fresh (user, rec) VALUES (?, ?)").run(user, JSON.stringify(next));
      return true;
    },
    startOver: async (user, start) =>
      people.transaction(() => {
        const rec = freshOf(user);
        if (rec?.pending?.id !== start.id) return false;
        for (const table of ["account_links", "account_branches", "account_asks"]) people.query(`DELETE FROM ${table} WHERE user = ?`).run(user);
        start.links.forEach((l, i) => people.query("INSERT INTO account_links (user, seq, link) VALUES (?, ?, ?)").run(user, i + 1, JSON.stringify(l)));
        people.query("INSERT OR REPLACE INTO account_fresh (user, rec) VALUES (?, ?)").run(user, JSON.stringify({ pending: null, lastAt: rec.lastAt }));
        return true;
      })(),
  };
  const githubSecret = opts.githubSecret === undefined ? (process.env.GITHUB_WEBHOOK_SECRET ?? null) : opts.githubSecret;
  const mailboxes: MailboxStore = {
    load: async (id) => {
      const row = people.query("SELECT rec FROM mailboxes WHERE id = ?").get(id) as { rec: string } | null;
      return row ? (JSON.parse(row.rec) as { a: string | null; b: string | null; firstAt: number }) : null;
    },
    save: async (id, rec) => void people.query("INSERT OR REPLACE INTO mailboxes (id, rec) VALUES (?, ?)").run(id, JSON.stringify(rec)),
    drop: async (id) => void people.query("DELETE FROM mailboxes WHERE id = ?").run(id),
  };
  // Expired pairing mailboxes go on startup and hourly (reads expire them lazily too).
  const sweepMailboxes = () => {
    const now = Date.now();
    people.query("DELETE FROM machine_boxes WHERE at < ?").run(now - MACHINE_BOX_TTL_MS);
    people.query("DELETE FROM account_asks WHERE at < ?").run(now - ENROLL_TTL_MS);
    for (const r of people.query("SELECT mpk FROM machines WHERE seen_at < ?").all(now - MACHINE_UNSEEN_MS) as { mpk: string }[]) {
      if (machineSockets.has(r.mpk)) continue;
      people.query("DELETE FROM machines WHERE mpk = ?").run(r.mpk);
      people.query("DELETE FROM machine_boxes WHERE mpk = ?").run(r.mpk);
      people.query("DELETE FROM machine_links WHERE mpk = ?").run(r.mpk);
    }
    for (const r of people.query("SELECT id, rec FROM mailboxes").all() as { id: string; rec: string }[]) {
      try {
        if (now - (JSON.parse(r.rec) as { firstAt: number }).firstAt > MAILBOX_TTL_MS) people.query("DELETE FROM mailboxes WHERE id = ?").run(r.id);
      } catch {
        people.query("DELETE FROM mailboxes WHERE id = ?").run(r.id);
      }
    }
  };
  sweepMailboxes();
  const mailboxSweep = setInterval(sweepMailboxes, 3_600_000);
  mailboxSweep.unref?.();

  /** The throwaway in-memory DBs standing in for rooms that don't exist, by the store using one: closed by doneWith. */
  const stubs = new WeakMap<RoomDb, Database>();
  /** A store for the room; rooms that don't exist get a throwaway in-memory DB (so no file appears). */
  const storeFor = (roomId: string, creating: boolean): RoomDb => {
    let db = dbs.get(roomId);
    let stub = false;
    if (!db) {
      if (!creating && !existsSync(file(roomId))) {
        db = new Database(":memory:");
        stub = true;
      } else {
        db = new Database(file(roomId), { create: true });
        db.run("PRAGMA journal_mode = WAL");
        dbs.set(roomId, db);
      }
    }
    const d = db;
    const made: Sql = {
      run: (q, ...p) => void d.query(q).run(...p),
      all: <T>(q: string, ...p: SqlParam[]) => d.query(q).all(...p) as T[],
      transaction: <T>(work: () => T): T => d.transaction(work)(),
    };
    const sql = stub ? made : (sqls.get(roomId) ?? made);
    if (!stub) {
      sqls.set(roomId, sql);
      const version = (d.query("PRAGMA data_version").get() as { data_version: number }).data_version;
      if (versions.get(roomId) !== version) forgetRoom(sql);
      versions.set(roomId, version);
    }
    const store = new RoomDb(sql, roomId);
    if (stub) stubs.set(store, d);
    return store;
  };
  const closeDb = (roomId: string) => {
    const sql = sqls.get(roomId);
    if (sql) forgetRoom(sql);
    sqls.delete(roomId);
    versions.delete(roomId);
    dbs.get(roomId)?.close();
    dbs.delete(roomId);
  };
  /** The caller is done with this store: a stand-in for a missing room is closed, a real room stays open. */
  const doneWith = (store: RoomDb) => {
    stubs.get(store)?.close();
    stubs.delete(store);
  };
  /** Creates in flight, by room: a refused one removes the file only when no other create of that id is still running. */
  const creating = new Map<string, number>();
  const book = people.transaction(
    () =>
      new PeopleBook({
        run: (q, ...p) => void people.query(q).run(...p),
        all: <T>(q: string, ...p: SqlParam[]) => people.query(q).all(...p) as T[],
        transaction: <T>(work: () => T): T => people.transaction(work)(),
      }),
  )();
  const ownedCount = (user: string) => (people.query("SELECT COUNT(*) AS n FROM owned WHERE user = ?").get(user) as { n: number }).n;
  const noteOf = (user: string) => book.note(book.summary(user, utcDay(clock()), ownedCount(user), clock()));
  const leaseNoted = (user: string, ask: LeaseAsk) => {
    const got = book.lease(user, ask);
    noteOf(user);
    return got;
  };
  const admin: PeopleAdmin = {
    people: async () => book.people(utcDay(clock())),
    summary: async (user) => book.summary(user, utcDay(clock()), ownedCount(user), clock()),
    set: async (user, change) => {
      book.setPerson(user, { ...book.person(user), ...change });
      noteOf(user);
      return book.summary(user, utcDay(clock()), ownedCount(user), clock());
    },
  };
  const stripeBook: StripeBook = {
    person: async (user) => book.person(user),
    setPlan: async (user, plan) => void (await admin.set(user, { plan })),
    customer: async (c) => book.customer(c),
    linkCustomer: async (c, user) => book.linkCustomer(c, user),
    newer: async (c, at) => book.newer(c, at),
  };
  const listOf = (user: string) => (people.query("SELECT entry FROM owned WHERE user = ?").all(user) as { entry: string }[]).map((r) => JSON.parse(r.entry) as DirectoryEntry);

  // What every room runs with. `now` (tests) is the clock the room reads.
  const services = Layer.mergeAll(
    Layer.succeed(Human, human),
    Layer.succeed(Policy, policy),
    Layer.succeed(GithubApp, opts.githubApp === undefined ? githubAppFrom({ appId: process.env.GITHUB_APP_ID, privateKey: process.env.GITHUB_APP_PRIVATE_KEY }) : opts.githubApp),
    Layer.succeed(GithubPush, opts.githubPush === undefined ? (githubSecret ? githubPushFrom() : null) : opts.githubPush),
    Layer.succeed(Directory, {
      list: async (user: string) => listOf(user),
      // Synchronous SQLite: the count and the hold happen with nothing in between.
      reserve: async (user: string, room: string, most: number) => {
        const { ok, stale } = reserveSlot(listOf(user), room, most, Date.now());
        for (const r of stale) people.query("DELETE FROM owned WHERE user = ? AND room = ?").run(user, r);
        if (ok && !listOf(user).some((e) => e.room === room)) people.query("INSERT INTO owned (user, room, entry) VALUES (?, ?, ?)").run(user, room, JSON.stringify(holdEntry(room, Date.now())));
        return ok;
      },
      release: async (user: string, room: string) => {
        const row = people.query("SELECT entry FROM owned WHERE user = ? AND room = ?").get(user, room) as { entry: string } | null;
        if (row && releasable(JSON.parse(row.entry) as DirectoryEntry)) people.query("DELETE FROM owned WHERE user = ? AND room = ?").run(user, room);
      },
      person: async (user: string) => book.person(user),
      seen: async (user: string, login: string) => {
        book.setLogin(user, login);
        noteOf(user);
      },
      lease: async (user: string, ask: LeaseAsk) => leaseNoted(user, ask),
    }),
    clockLayer(opts.now),
  );
  const relay = makeRelay(services);
  const devRelay = Context.add(relay, Policy, { ...policy, noRateLimits: true });
  const devLimitsFor = (req: Request, peer: string | null) => !!opts.devNoRateLimits && devRequestOk(req, peer ?? undefined);
  const clock = opts.now ?? Date.now;
  const githubRoutes: GithubRoutes = {
    rooms: async (repo) => (people.query("SELECT room FROM github_routes WHERE repo = ?").all(repo) as { room: string }[]).map((r) => r.room),
    enqueue: async (room, item) => {
      if (!existsSync(file(room))) return false;
      const db = storeFor(room, false);
      if (!db.exists() || db.isLegacy()) return false;
      db.enqueueGithub(item.repo, JSON.stringify(item), clock(), GITHUB_QUEUE_TTL_MS, GITHUB_QUEUE_MAX);
      return true;
    },
    drop: async (repo, room) => void people.query("DELETE FROM github_routes WHERE repo = ? AND room = ?").run(repo, room),
  };
  const pageCache = policy.pageKey ? memoryPages(64 * 1024 ** 2, clock) : null;
  const pageFromRoom = async (req: Request, roomId: string, rest: string): Promise<Response> => {
    const db = storeFor(roomId, false);
    try {
      return (await onHttp(relay, db, req, rest)).res;
    } finally {
      doneWith(db);
    }
  };

  const pusher = opts.pusher === undefined ? pusherFrom(pushConfigFrom(process.env)) : opts.pusher;
  const wake = async (p: Pusher, { room, wakes }: NonNullable<Effects["push"]>) => {
    const dead = await p.send(wakes);
    if (!dead.length || !existsSync(file(room))) return;
    const db = storeFor(room, false);
    try {
      db.dropPushTokens(dead);
    } finally {
      doneWith(db);
    }
  };
  const liveOut = async (p: Pusher, { room, sends }: NonNullable<Effects["live"]>) => {
    const dead = (await p.live?.(sends)) ?? [];
    if (!dead.length || !existsSync(file(room))) return;
    const db = storeFor(room, false);
    try {
      db.dropDeadLive(dead);
    } finally {
      doneWith(db);
    }
  };
  const checkpointTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const armCheckpoint = (roomId: string, at: number | null) => {
    clearTimeout(checkpointTimers.get(roomId));
    checkpointTimers.delete(roomId);
    if (at === null) return;
    const timer = setTimeout(() => fireCheckpoint(roomId), Math.min(Math.max(0, at - Date.now()), 2_147_000_000));
    timer.unref?.();
    checkpointTimers.set(roomId, timer);
  };
  const fireCheckpoint = (roomId: string) => {
    checkpointTimers.delete(roomId);
    const open = dbs.has(roomId);
    const db = storeFor(roomId, false);
    const fx = db.exists() ? runRoomSync(relay, db, checkpointAlarm(sockets.get(roomId)?.size ?? 0)) : null;
    if (!open) closeDb(roomId);
    if (fx) apply(roomId, fx);
  };
  const apply = (roomId: string, fx: Effects, sender?: ServerWebSocket<SocketData>) => {
    const room = sockets.get(roomId) ?? new Set();
    if (fx.push && pusher) void wake(pusher, fx.push).catch((e: unknown) => console.error(`wake: ${e instanceof Error ? e.message : "error"}`));
    if (fx.live && pusher) void liveOut(pusher, fx.live).catch((e: unknown) => console.error(`live: ${e instanceof Error ? e.message : "error"}`));
    for (const ws of room) for (const f of (ws.data.watch ? fx.watch : undefined) ?? fx.broadcast ?? []) ws.send(f);
    if (fx.others) for (const ws of room) if (ws !== sender && !ws.data.watch) ws.send(fx.others);
    if (fx.ephemeral) for (const ws of room) if (ws !== sender && ws.data.presence) ws.send(fx.ephemeral);
    if (fx.follow && sender) {
      const docs = (sender.data.docs ??= new Set());
      if (fx.follow.on) docs.add(fx.follow.th);
      else docs.delete(fx.follow.th);
    }
    if (fx.doc) for (const ws of room) if (ws !== sender && ws.data.docs?.has(fx.doc.th)) ws.send(fx.doc.frame);
    for (const f of fx.readers ?? []) for (const ws of room) if (ws.data.reads && !ws.data.watch) ws.send(f);
    if (fx.disconnect) for (const ws of room) if (ws.data.pk === fx.disconnect.pk) ws.close(CLOSE_REMOVED, GONE_WORDS[fx.disconnect.how]);
    for (const l of fx.github ?? []) {
      if (l.on) people.query("INSERT OR IGNORE INTO github_routes (repo, room) VALUES (?, ?)").run(l.repo, l.room);
      else people.query("DELETE FROM github_routes WHERE repo = ? AND room = ?").run(l.repo, l.room);
    }
    if (fx.lease) {
      const { user, ask } = fx.lease;
      runRoomSync(relay, storeFor(roomId, false), leaseTake(leaseNoted(user, ask), ask.day));
    }
    for (const u of fx.directory ?? []) {
      if (u.entry) people.query("INSERT OR REPLACE INTO owned (user, room, entry) VALUES (?, ?, ?)").run(u.user, u.room, JSON.stringify(u.entry));
      else people.query("DELETE FROM owned WHERE user = ? AND room = ?").run(u.user, u.room);
    }
    if (fx.reopen) for (const ws of room) ws.close(CLOSE_UPDATE, "update Channels");
    if (fx.checkpointAt !== undefined && !fx.wipe) armCheckpoint(roomId, fx.checkpointAt);
    if (fx.wipe) {
      armCheckpoint(roomId, null);
      pageCache?.forget(roomId);
      const sql = sqls.get(roomId);
      if (sql) requestsGone(sql);
      closeDb(roomId);
      for (const suffix of ["", "-wal", "-shm"]) rmSync(file(roomId) + suffix, { force: true });
      for (const ws of room) ws.close(CLOSE_CLOSED, "channel closed");
      sockets.delete(roomId);
    }
  };

  /**
   * Expire idle rooms: the Bun relay's version of the Worker's alarm. Runs hourly when the relay
   * expires idle rooms at all; returns how many it expired (tests call it directly).
   */
  const sweep = (): number => {
    if (!policy.expireAfterDays) return 0;
    let expired = 0;
    for (const f of readdirSync(dataDir)) {
      const m = /^([0-9a-f]{32})\.sqlite$/.exec(f);
      if (!m || sockets.get(m[1]!)?.size) continue;
      const open = dbs.has(m[1]!);
      const db = storeFor(m[1]!, false);
      if (!runRoomSync(relay, db, idleExpired)) {
        if (!open) closeDb(m[1]!);
        continue;
      }
      apply(m[1]!, runRoomSync(relay, db, expire));
      expired++;
    }
    return expired;
  };
  const sweeper = policy.expireAfterDays ? setInterval(sweep, 3_600_000) : undefined;
  sweeper?.unref?.();
  for (const f of readdirSync(dataDir)) {
    const m = /^([0-9a-f]{32})\.sqlite$/.exec(f);
    if (!m) continue;
    const db = storeFor(m[1]!, false);
    const at = db.exists() ? checkpointDeadline(db) : null;
    closeDb(m[1]!);
    if (at !== null) armCheckpoint(m[1]!, at);
  }

  let proxyHinted = false;
  const dialLoopback = dialRoomAt(() => {
    const host = !server.hostname || server.hostname === "0.0.0.0" || server.hostname === "::" ? "127.0.0.1" : server.hostname;
    return `${host.includes(":") ? `[${host}]` : host}:${server.port}`;
  });
  const server = Bun.serve<SocketData>({
    port: opts.port ?? 8787,
    hostname: opts.hostname ?? "0.0.0.0",
    idleTimeout: 0,
    maxRequestBodySize: Math.max(MAX_REQUEST_BYTES, MAX_BLOB_BYTES, MAX_SNAPSHOT_REQUEST_BYTES) + 64 * 1024,
    async fetch(req, server) {
      try {
        const url = new URL(req.url);
        // Dev sign-in answers only this machine, directly: never a request a proxy passed on.
        if (human?.dev && req.headers.has(HUMAN_HEADER) && !devRequestOk(req, server.requestIP(req)?.address)) {
          return Response.json({ error: "dev sign-in only takes requests made on this machine, not through a proxy" }, { status: 403 });
        }
        if (web && !url.pathname.startsWith("/v1/") && (req.method === "GET" || req.method === "HEAD")) return web(url.pathname);
        if (url.pathname === "/") return new Response("Kiwi Channels relay (bun)\n");
        // The desktop app's renderer isn't served by the relay: /v1/* answers any origin.
        if (req.method === "OPTIONS" && url.pathname.startsWith("/v1/")) return corsPreflight();
        if (url.pathname === "/v1/config") return withCors(await relayConfig(human, process.env.GITHUB_APP_CLIENT_ID));
        const peer = server.requestIP(req)?.address ?? null;
        const forwarded = req.headers.get("x-forwarded-for");
        const ip = clientAddress(peer, forwarded, trustProxy);
        const proxy = proxyHinted ? null : untrustedProxy(peer, forwarded, trustProxy);
        if (proxy) {
          proxyHinted = true;
          process.stderr.write(`${trustProxyHint(proxy)}\n`);
        }
        const mailbox = await onMailboxHttp(req, mailboxes, ip ? { ip, allow: (from) => writeAllowed(`${instance}:${from}`) } : {});
        if (mailbox) return mailbox;
        const machine = await onMachineHttp(req, machines, {
          now: clock,
          perMachine: (key) => allowPerMinute(key, MACHINE_ASKS_PER_MINUTE, clock()),
          ...(ip ? { perAddress: () => allowPerMinute(`machine-ip:${instance}:${ip}`, MACHINE_WRITES_PER_ADDRESS, clock()) } : {}),
        });
        if (machine instanceof Response) return machine;
        const book = await onBookHttp(req, books, {
          now: clock,
          ...(ip ? { perAddress: () => allowPerMinute(`book-ip:${instance}:${ip}`, MACHINE_WRITES_PER_ADDRESS, clock()) } : {}),
        });
        if (book) return book;
        const person = await onPersonHttp(req, personMachines, { now: clock });
        if (person) return person;
        const paid = await onStripeHttp(req, opts.stripeWebhookSecret ?? process.env.STRIPE_WEBHOOK_SECRET, stripeBook, clock());
        if (paid) return paid;
        const admined = await onAdminHttp(req, human, policy, admin, clock());
        if (admined) return admined;
        if (isAccountPath(url.pathname)) {
          if (req.method === "OPTIONS") return corsPreflight();
          const user = await accountUser(req, human);
          if (user instanceof Response) return user;
          const account = await onAccountHttp(req, accounts, user, {
            now: clock,
            perAccount: (key) => allowPerMinute(key, ACCOUNT_ASKS_PER_MINUTE, clock()),
            ...(ip ? { perAddress: () => allowPerMinute(`account-ip:${instance}:${ip}`, MACHINE_WRITES_PER_ADDRESS, clock()) } : {}),
          });
          if (account) return account;
        }
        if (url.pathname === MUX_PATH) {
          const data: SocketData = { roomId: "", pk: "", since: 0, presence: false, reads: false, echo: false, watch: false };
          if (server.upgrade(req, { data, headers: wsHeaders(req) })) return undefined;
          return withCors(errorResponse(new UpdateRequired({ message: "expected websocket" })));
        }
        if (machine) {
          const to = "line" in machine ? { line: { mpk: machine.line, id: machine.id, meter: new LineMeter(), back: new LineMeter() } } : { machine: machine.upgrade };
          const data: SocketData = { ...to, roomId: "", pk: "line" in machine ? machine.line : machine.upgrade, since: 0, presence: false, reads: false, echo: false, watch: false };
          if (server.upgrade(req, { data, headers: wsHeaders(req) })) return undefined;
          return withCors(errorResponse(new UpdateRequired({ message: "expected websocket" })));
        }
        const github = await onGithubHttp(req, githubSecret, githubRoutes, clock);
        if (github) return github;
        const route = parseRoomPath(url.pathname);
        if (!route) return withCors(errorResponse(new NotFound({ message: "not found" })));
        // No fingerprint: 426 before the room file is opened.
        const early = missingFingerprint(req.method, route.rest, url);
        if (early) return withCors(errorResponse(early));
        const gate = await gateRoom(req, route.roomId, route.rest);
        if (gate instanceof Response) return withCors(gate);
        if (pageCache && PAGE_PATH.test(route.rest))
          return withCors(await edgePage(req, route.roomId, route.rest, policy.pageKey, pageCache, () => pageFromRoom(req, route.roomId, route.rest), clock()));
        const isCreate = route.rest === "/create";
        const db = storeFor(route.roomId, isCreate);
        if (isCreate) creating.set(route.roomId, (creating.get(route.roomId) ?? 0) + 1);
        const noRoom = () => {
          try {
            return !db.exists();
          } catch {
            return false;
          }
        };
        let empty: boolean | undefined;
        try {
          if (route.rest === "/ws") {
            if (db.isLegacy()) {
              apply(route.roomId, { wipe: true });
              return withCors(errorResponse(gone()));
            }
            const pk = await runRoom(relay, db, authenticateSocket(req));
            const since = Number(url.searchParams.get("since") ?? 0) || 0;
            if (
              server.upgrade(req, {
                data: {
                  roomId: route.roomId,
                  pk,
                  since,
                  presence: takesPresence(url) && !wantsWatch(url),
                  reads: wantsReads(url),
                  echo: wantsEcho(url),
                  watch: wantsWatch(url),
                  devLimits: devLimitsFor(req, peer),
                },
                headers: wsHeaders(req),
              })
            )
              return undefined;
            return withCors(errorResponse(new UpdateRequired({ message: "expected websocket" })));
          }
          const result = await onHttp(devLimitsFor(req, peer) ? devRelay : relay, db, req, route.rest);
          if (isCreate) empty = noRoom();
          if (result.fx) apply(route.roomId, result.fx);
          return withCors(result.res);
        } finally {
          doneWith(db);
          if (isCreate) {
            const left = (creating.get(route.roomId) ?? 1) - 1;
            if (left) creating.set(route.roomId, left);
            else creating.delete(route.roomId);
            // A create that ended without a room (refused before auth, or failed) leaves no file behind.
            if (!left && (empty ?? noRoom())) {
              closeDb(route.roomId);
              for (const suffix of ["", "-wal", "-shm"]) rmSync(file(route.roomId) + suffix, { force: true });
            }
          }
        }
      } catch (err) {
        return withCors(errorResponse(err));
      }
    },
    websocket: {
      idleTimeout: 120,
      open(ws) {
        if (ws.data.line) {
          const { mpk, id } = ws.data.line;
          const lines = lineSockets.get(mpk) ?? new Map<string, ServerWebSocket<SocketData>>();
          lineSockets.set(mpk, lines.set(id, ws));
          if (!machineSockets.has(mpk) || lines.size > LINES_MAX) ws.close(4002, "that computer went away");
          return;
        }
        if (ws.data.roomId === "" && !ws.data.machine) {
          ws.data.mux = muxSession((f) => void ws.send(f), dialLoopback);
          return;
        }
        const mpk = ws.data.machine;
        if (mpk) {
          machineSockets.get(mpk)?.ws.close(4001, "replaced by a newer connection");
          dropLines(mpk);
          machineSockets.set(mpk, { ws, since: clock() });
          for (const b of people.query("SELECT id, box, at FROM machine_boxes WHERE mpk = ? AND at >= ? ORDER BY at").all(mpk, clock() - MACHINE_BOX_TTL_MS) as MachineBox[]) {
            ws.send(JSON.stringify({ box: b }));
          }
          return;
        }
        let set = sockets.get(ws.data.roomId);
        if (!set) sockets.set(ws.data.roomId, (set = new Set()));
        set.add(ws);
        const db = storeFor(ws.data.roomId, false);
        try {
          for (const f of runRoomSync(relay, db, welcomeFrames(ws.data.since, ws.data.reads, ws.data.watch))) ws.send(f);
          // A connection counts as activity for idle expiry.
          runRoomSync(relay, db, touch);
        } finally {
          doneWith(db);
        }
      },
      message(ws, data) {
        const raw = typeof data === "string" ? data : new TextDecoder().decode(data);
        if (ws.data.mux) return ws.data.mux.message(raw);
        if (raw === PING) return void ws.send(PONG);
        if (ws.data.machine) return onMachineFrame(ws.data.machine, ws, raw);
        if (ws.data.line) {
          const { mpk, id, meter } = ws.data.line;
          const frame = meter.takes(raw, clock()) ? frameFromApp(raw, id) : null;
          if (frame === null) ws.close(4003, "that isn't a frame a line takes");
          else if (lineSockets.get(mpk)?.get(id) === ws) machineSockets.get(mpk)?.ws.send(frame);
          return;
        }
        const db = storeFor(ws.data.roomId, false);
        let fx: Effects;
        try {
          fx = runRoomSync(ws.data.devLimits ? devRelay : relay, db, onClientFrame(raw, ws.data.pk, ws.data.echo, { docs: ws.data.docs ?? new Set(), watch: ws.data.watch }));
        } finally {
          doneWith(db);
        }
        for (const f of [fx.reply ?? []].flat()) ws.send(f);
        apply(ws.data.roomId, fx, ws);
      },
      close(ws) {
        if (ws.data.mux) return ws.data.mux.close();
        if (ws.data.line) {
          const { mpk, id } = ws.data.line;
          lineSockets.get(mpk)?.delete(id);
          if (!lineSockets.get(mpk)?.size) lineSockets.delete(mpk);
          machineSockets.get(mpk)?.ws.send(lineGone(id));
          return;
        }
        const mpk = ws.data.machine;
        if (mpk) {
          if (machineSockets.get(mpk)?.ws !== ws) return;
          machineSockets.delete(mpk);
          dropLines(mpk);
          people.query("UPDATE machines SET seen_at = ? WHERE mpk = ?").run(clock(), mpk);
          return;
        }
        sockets.get(ws.data.roomId)?.delete(ws);
        const db = storeFor(ws.data.roomId, false);
        try {
          runRoomSync(relay, db, touch);
        } finally {
          doneWith(db);
        }
      },
    },
  });
  return Object.assign(server, { sweep, fireCheckpoint, checkpointArmed: (roomId: string) => checkpointTimers.has(roomId) });
}

function memoryPages(maxBytes: number, now: () => number): PageCache & { forget(roomId: string): void } {
  const entries = new Map<string, { body: string; at: number }>();
  let bytes = 0;
  const drop = (key: string) => {
    const e = entries.get(key);
    if (!e) return;
    bytes -= e.body.length;
    entries.delete(key);
  };
  return {
    match: async (key) => {
      const e = entries.get(key);
      if (!e) return undefined;
      if (now() - e.at > PAGE_CACHE_SECONDS * 1000) return void drop(key);
      return new Response(e.body);
    },
    put: async (key, res) => {
      const body = await res.text();
      if (body.length > maxBytes / 8) return;
      drop(key);
      entries.set(key, { body, at: now() });
      bytes += body.length;
      for (const k of entries.keys()) {
        if (bytes <= maxBytes) break;
        drop(k);
      }
    },
    forget: (roomId) => {
      for (const k of [...entries.keys()]) if (k.includes(`/${roomId}/`)) drop(k);
    },
  };
}

/**
 * Serves the static site the way the Worker's static assets do: real files as
 * they are, any other page address gets index.html (so /join/<code> loads
 * the page), and the same security headers as site/_headers: the page
 * connects to this relay only.
 */
function webApp(app: WebApp): (pathname: string) => Response {
  const root = resolve(app.dir);
  if (!existsSync(join(root, "index.html"))) throw new Error(`no index.html in ${root} (build it with: bun run ui:build)`);
  const security = {
    "content-security-policy":
      "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
  };
  const scene = { ...security, "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; frame-ancestors 'self'" };
  const demo = {
    ...security,
    "content-security-policy":
      "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' data: blob:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
  };
  const policyFor = (rel: string) => (/^\/afk\/scene(\.html)?$/.test(rel) ? scene : rel.startsWith("/demo/") ? demo : security);
  const isFile = (p: string) => existsSync(p) && statSync(p).isFile();

  return (pathname) => {
    let rel: string;
    try {
      rel = decodeURIComponent(pathname);
    } catch {
      return new Response("bad path\n", { status: 400 });
    }
    const path = resolve(root, "." + rel);
    // Never outside the dashboard folder, and never Cloudflare's own config files.
    const inside = path.startsWith(root + sep) && !["_headers", "_redirects"].includes(basename(path));
    if (inside && isFile(path)) {
      const headers: Record<string, string> = { ...policyFor(rel) };
      // Vite fingerprints everything under /assets; the rest must be rechecked each time.
      headers["cache-control"] = rel.startsWith("/assets/") ? "public, max-age=31536000, immutable" : rel.startsWith("/reactions/") ? "public, max-age=86400" : "no-cache";
      if (rel.startsWith("/reactions/")) headers["access-control-allow-origin"] = "*";
      // The installers are fetched with curl | sh and must read as text.
      if (/^\/install(\.sh|\.ps1)?$/.test(rel)) headers["content-type"] = "text/plain; charset=utf-8";
      return new Response(Bun.file(path), { headers });
    }
    const page = [`${path}.html`, join(path, "index.html")].find(isFile);
    if (inside && page) return new Response(Bun.file(page), { headers: { ...policyFor(rel), "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" } });
    // A missing file (it has an extension) is a 404, not the app: a stale script must fail loudly.
    if (/\.[A-Za-z0-9]+$/.test(basename(rel))) return new Response("not found\n", { status: 404, headers: security });
    return new Response(Bun.file(join(root, "index.html")), { headers: { ...security, "cache-control": "no-cache" } });
  };
}

const usage = (cmd: string) => `Kiwi Channels relay (Bun)

Usage: ${cmd} [options]

  --port <n>                    port to listen on (default 8787; env PORT)
  --hostname <addr>             address to bind (default 0.0.0.0; 127.0.0.1 behind a reverse proxy; env KIWI_HOSTNAME)
  --data <dir>                  where rooms are stored (default .relay-data; env KIWI_DATA)
  --web <dir>                   serve the static site from here (default site/ when present; env KIWI_WEB)
  --no-web                      don't serve the static site
  --dev-sign-in                 testing only: the token "dev:<name>" signs in as <name>, no password.
                                Needs --hostname 127.0.0.1 (or localhost); refused on any other address.
  --dev-no-rate-limits          testing only: no per-minute cap on a member's messages or history reads,
                                for requests made on this machine directly (never through a proxy).
                                Needs --hostname 127.0.0.1 (or localhost), like --dev-sign-in.
  --trust-proxy [addr,cidr]     a reverse proxy sits in front (env KIWI_TRUST_PROXY=1, or a list).
                                Bare, or =1: trust a loopback peer. An address or CIDR (repeat
                                the flag, or comma-separate) trusts that peer too, for example
                                --trust-proxy 172.17.0.1 for Docker's bridge. A trusted peer's
                                last X-Forwarded-For address is the client. Any other peer
                                ignores the header. A prefix of /0 is refused.

  GITHUB_APP_CLIENT_ID and GITHUB_APP_CLIENT_SECRET (env only, the secret is a secret) turn on
  sign-in with your GitHub App. Without them the relay has no sign-in: anyone can create channels.
  Beta and quota settings are read from the environment: the same KIWI_* keys the
  Worker reads from wrangler.jsonc (see src/relay/policy.ts). Unset: no gate, no quotas.
`;

/** The relay from the command line: `bun src/relay/bun.ts …` from a checkout, or `kiwi relay …` from the binary. */
export function runRelay(argv: string[], cmd = "bun src/relay/bun.ts"): void {
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(usage(cmd));
    process.exit(0);
  }
  const joined = argv.find((a) => /^--[a-z-]+=/.test(a));
  if (joined) {
    const flag = joined.slice(0, joined.indexOf("="));
    process.stderr.write(`${cmd} takes a flag's value after a space: write ${flag} ${joined.slice(flag.length + 1)}, not ${joined} (it would be ignored).\n`);
    process.exit(2);
  }
  const arg = (name: string, env: string) => {
    const i = argv.indexOf(name);
    return (i >= 0 ? argv[i + 1] : undefined) ?? (process.env[env] || undefined);
  };
  const hostname = arg("--hostname", "KIWI_HOSTNAME");
  const dev = argv.includes("--dev-sign-in");
  if (dev && !devHostOk(hostname)) {
    process.stderr.write("--dev-sign-in lets anyone sign in as anyone: it needs --hostname 127.0.0.1 (or localhost).\n");
    process.exit(2);
  }
  const unlimited = argv.includes("--dev-no-rate-limits");
  if (unlimited && !devHostOk(hostname)) {
    process.stderr.write("--dev-no-rate-limits lets one member flood a channel: it needs --hostname 127.0.0.1 (or localhost).\n");
    process.exit(2);
  }
  let trustProxy: TrustProxy;
  try {
    trustProxy = trustProxyFromArgs(argv, process.env.KIWI_TRUST_PROXY);
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : "bad --trust-proxy"}\n`);
    process.exit(2);
  }
  const devFlag = dev ? "--dev-sign-in" : unlimited ? "--dev-no-rate-limits" : null;
  if (devFlag && trustsAProxy(trustProxy)) {
    process.stderr.write(`${devFlag} is for requests made on this machine: it can't go with --trust-proxy (or KIWI_TRUST_PROXY), since a proxy in front passes other people's requests on.\n`);
    process.exit(2);
  }
  const human = dev ? devHumanAuth() : githubHumanAuth({ clientId: process.env.GITHUB_APP_CLIENT_ID || undefined, clientSecret: process.env.GITHUB_APP_CLIENT_SECRET || undefined });
  const siteDir = resolve(import.meta.dir, "../../site");
  const builtUi = resolve(import.meta.dir, "../../ui/dist");
  const defaultSite = existsSync(join(siteDir, "index.html")) ? siteDir : existsSync(join(builtUi, "index.html")) ? builtUi : undefined;
  const webDir = argv.includes("--no-web") ? undefined : (arg("--web", "KIWI_WEB") ?? defaultSite);
  const server = startRelay({
    port: Number(arg("--port", "PORT") ?? 8787),
    hostname,
    dataDir: arg("--data", "KIWI_DATA"),
    human,
    web: webDir ? { dir: webDir } : null,
    trustProxy,
    devNoRateLimits: unlimited,
  });
  console.log(`Kiwi Channels relay listening on ${server.url}`);
  console.log(`  sign-in: ${human?.dev ? 'DEV: the token "dev:<name>" is <name>, no password (this machine only)' : human ? `GitHub (app ${process.env.GITHUB_APP_CLIENT_ID})` : "off"}`);
  if (unlimited) console.log("  rate limits: DEV: off for requests made on this machine, not through a proxy");
  console.log(`  site: ${webDir ? resolve(webDir) : "not served"}`);
}

if (import.meta.main) runRelay(process.argv.slice(2));
