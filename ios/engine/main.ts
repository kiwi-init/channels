import { bookClient, BookRefused, followBooks, openBook, type BookAnswer, type ChannelBook } from "@kiwi/core/book.ts";
import { Channel, ChannelGone, RelayError } from "@kiwi/core/client.ts";
import { decodeJoinCode } from "@kiwi/core/join-code.ts";
import { claimDevice, continuesList, joinList, readDeviceList, readListSet, type DeviceLink, type ListSet } from "@kiwi/core/devices.ts";
import { deniedIn, standingIn } from "@kiwi/core/device-standings.ts";
import type { EnrollGrant } from "@kiwi/core/enroll.ts";
import type { Signed, SigningBudget } from "@kiwi/core/sas.ts";
import type { Member } from "@kiwi/core/membership.ts";
import { handleFor } from "@kiwi/core/names.ts";
import { personOf } from "@kiwi/core/room-rules.ts";
import { generateIdentity, type Identity } from "@kiwi/core/identity.ts";
import { pollToken, startDevice, type SignInFetch } from "@kiwi/core/github-device.ts";

import type { ChannelIdentityView, EnrollPersonView, EnrollStatusView, FromMachine } from "../../desktop/src/bridge.ts";
import { createEnrollee, type Enrollee } from "../../desktop/src/devices.ts";
import { Keyring } from "../../desktop/src/keyring.ts";
import { channelAccess } from "../../desktop/src/seats.ts";
import { personMachines, type Asker, type PairedComputer } from "../../desktop/src/remote.ts";
import { timedFetch } from "../../desktop/src/within.ts";
import { withoutPurchaseLinks } from "./refusal.ts";
import { acceptSeat, settleSeat, withAccess } from "../../desktop/src/seats.ts";
import { needsOf } from "./needs.ts";
import { asKeptNow, Keeping, keptNow } from "./keeping.ts";
import { liveKeys, registerLive, unregisterLive } from "./live.ts";
import { registerPush, unregisterPush } from "./push.ts";
import { ChangedError } from "./decide.ts";
import { Moves } from "./moves.ts";
import { LaterError, Room, SentError } from "./room.ts";
import type { Ask, BookJoin, EnrollStart, Fetched, HiddenSeat, OlderView, Push, Reply, RoomView, Saved } from "./wire.ts";

interface Handler {
  postMessage(json: string): void;
}

const ENROLL_EVERY_MS = 1_500;
const JOINS_EVERY_MS = 5_000;
const OPEN_WAIT_MS = 20_000;
const HOST_FETCH_MS = 25_000;
const BOOK_EVERY_MS = 25_000;

interface Hosts {
  webkit?: { messageHandlers?: { kiwi?: Handler } };
  kiwiAndroid?: Handler;
}

const handler = (): Handler | null => {
  const hosts = globalThis as Hosts;
  return hosts.webkit?.messageHandlers?.kiwi ?? hosts.kiwiAndroid ?? null;
};

let sink: (p: Push) => void = (p) => handler()?.postMessage(JSON.stringify(p));

const post = (p: Push): void => sink(p);

let saved: Saved | null = null;
let keyring: Keyring | null = null;
const rooms = new Map<string, Room>();
const moves = new Moves();
let computers = new Map<string, PairedComputer>();
let computersKnown = false;
let computersTimer: ReturnType<typeof setInterval> | null = null;
let joinsTimer: ReturnType<typeof setInterval> | null = null;
let bookTimer: ReturnType<typeof setInterval> | null = null;
let bookRun: Promise<void> | null = null;
let bookAgain = false;
let twoLists = false;
const bookSeen = new Map<string, number>();
const bookAsked = new Set<string>();
let enrolling: Enrolling | null = null;
let opening: AbortController | null = null;
const fetches = new Map<number, (got: Fetched) => void>();
let fetchSeq = 0;

interface Enrolling {
  relay: string;
  token: Promise<string>;
  enrollee: Enrollee;
  device: Identity | null;
  grant: EnrollGrant | null;
  stop: AbortController;
  asked: Promise<void> | null;
}
const COMPUTERS_EVERY_MS = 5 * 60_000;
const KEEP_EVERY_MS = 5_000;

const live = new Set<string>();
const warmed = new Set<string>();
const keeping = new Keeping(KEEP_EVERY_MS, { save, forget: (code) => post({ type: "forget", code }) });

const checks = new Map<string, Signed[]>();
const budget: SigningBudget = {
  load: (roomId) => checks.get(roomId) ?? [],
  save: (roomId, signed) => void checks.set(roomId, signed),
};

function keep(next: Saved): void {
  saved = next;
  post({ type: "saved", saved: next });
}

function seats(): ChannelIdentityView[] {
  return saved?.seats ?? [];
}

function stopAll(): void {
  if (computersTimer) clearInterval(computersTimer);
  computersTimer = null;
  if (joinsTimer) clearInterval(joinsTimer);
  joinsTimer = null;
  if (bookTimer) clearInterval(bookTimer);
  bookTimer = null;
  bookRun = null;
  bookAgain = false;
  bookSeen.clear();
  bookAsked.clear();
  sayTwoLists(false);
  for (const room of rooms.values()) room.stop();
  rooms.clear();
  keeping.clear();
  live.clear();
  warmed.clear();
  keyring?.stopAll();
  keyring = null;
}

function start(next: Saved, kept: Record<string, unknown> = {}, late: Record<string, unknown> = {}): number {
  stopAll();
  post({ type: "twoLists", on: false });
  saved = next;
  const ring = new Keyring({
    relay: () => saved?.relay ?? next.relay,
    seats,
    save: async (entry, approvedRequest) => {
      if (saved && keyring === ring) keep({ ...saved, seats: acceptSeat(saved.seats, entry, approvedRequest) });
    },
    access: async (code, pk, access) => {
      if (saved && keyring === ring) keep({ ...saved, seats: withAccess(saved.seats, code, pk, access) });
    },
    forget: async (code) => {
      if (saved && keyring === ring) keep({ ...saved, seats: saved.seats.filter((c) => c.code !== code) });
    },
    settle: async (code, how) => {
      const next = saved && keyring === ring ? settleSeat(saved.seats, code, how, saved.relay) : null;
      if (saved && next) keep({ ...saved, seats: next });
      return !!next;
    },
    prove: async (code, memberPk) => {
      const device = saved?.device;
      return device && !deniedIn(listsOf(device), device.key.pk) ? { device: await claimDevice(device.key, device.links, decodeJoinCode(code).roomId, memberPk) } : null;
    },
    githubToken: async () => null,
    person: personPk,
    mine: () => (computersKnown ? [...computers.keys()] : null),
    budget,
  });
  keyring = ring;
  for (const [code, sealed] of Object.entries(kept)) if (!keptNow(sealed)) post({ type: "forget", code });
  const clean = Object.fromEntries(Object.entries(kept).filter(([, sealed]) => keptNow(sealed)));
  for (const seat of next.seats) openRoom(ring, seat, seat.code ? clean[seat.code] : null, seat.code ? late[seat.code] : null);
  void warm(ring, clean);
  watchJoins();
  if (next.device) followBookSoon();
  if (next.person) {
    const load = () => void listComputers().catch(() => {});
    load();
    computersTimer = setInterval(load, COMPUTERS_EVERY_MS);
  }
  return rooms.size;
}

function personPk(): string | null {
  return saved?.person?.pk ?? saved?.device?.person.pk ?? null;
}

const viewOf = (sealed: unknown): unknown => (sealed && typeof sealed === "object" && "view" in sealed ? sealed.view : sealed);

function openRoom(ring: Keyring, seat: ChannelIdentityView, kept: unknown = null, late: unknown = null): void {
  if (!seat.code || !seat.access || rooms.has(seat.code)) return;
  const code = seat.code;
  const room = new Room(ring, seat, {
    emit: (view) => shown(ring, view),
    lost: (gone) => {
      post({ type: "left", code: gone });
      drop(gone);
    },
    person: personPk,
    log: (line) => post({ type: "log", line }),
    late: (late) => {
      if (rooms.get(code) === room) post({ type: "late", code, late });
    },
    devices: (links) => heardList(ring, links),
    needs: needsOf,
  });
  rooms.set(code, room);
  void room.start(kept, late);
}

function drop(code: string): void {
  rooms.get(code)?.stop();
  rooms.delete(code);
  keeping.drop(code);
  live.delete(code);
  warmed.delete(code);
  post({ type: "gone", code });
}

function shown(ring: Keyring, view: RoomView): void {
  if (view.connection === "live") live.add(view.code);
  else if (warmed.has(view.code) && !live.has(view.code) && view.messages.length === 0) return rooms.get(view.code)?.tellAgain();
  post({ type: "room", room: view });
  const room = rooms.get(view.code);
  if (room && !view.gone) keeping.shown(view.code, room.changes(), view.connection === "live");
}

async function save(code: string, stands: () => boolean): Promise<void> {
  const ring = keyring;
  const room = rooms.get(code);
  const view = room?.shown();
  if (!ring || !room || !view || !stands()) return;
  const [sealed, rows] = await Promise.all([ring.keep(code, view), room.held().catch(() => null)]);
  if (sealed && keyring === ring && rooms.get(code) === room && stands()) post({ type: "kept", code, sealed: asKeptNow({ view: sealed, ...(rows ?? {}) }) });
}

async function warm(ring: Keyring, kept: Record<string, unknown>): Promise<void> {
  await Promise.all(
    Object.entries(kept).map(async ([code, sealed]) => {
      if (!rooms.has(code) || live.has(code)) return;
      const view = (await ring.openKept(code, viewOf(sealed)).catch(() => null)) as RoomView | null;
      if (!view || typeof view !== "object" || view.code !== code || keyring !== ring || live.has(code)) return;
      warmed.add(code);
      post({ type: "room", room: { ...view, connection: "connecting" } });
    }),
  );
}

let taking: Promise<unknown> = Promise.resolve();

function heardList(ring: Keyring, links: unknown): void {
  void taken(ring, links, "channel").then((newer) => {
    if (newer) followBookAgain();
  });
}

function followBookAgain(): void {
  if (bookRun) bookAgain = true;
  else followBookSoon();
}

function taken(ring: Keyring, links: unknown, from: "relay" | "channel"): Promise<boolean> {
  const took = taking.then(() => (keyring === ring ? takeList(links, from) : false)).catch(() => false);
  taking = took;
  return took;
}

function sayTwoLists(on: boolean): void {
  if (twoLists === on) return;
  twoLists = on;
  post({ type: "twoLists", on });
}

type EnrolledPhone = NonNullable<Saved["device"]>;

const listsOf = (device: EnrolledPhone): ListSet => ({ links: device.links, branches: device.branches ?? [] });

function removerIn(lists: readonly DeviceLink[][], person: string, pk: string): string {
  const links = lists.flat();
  const by = links.find((l) => l.op === "revoke" && l.device === pk)?.pk;
  if (by === person) return "your person key";
  const added = links.find((l) => l.op === "add" && l.device === by);
  return added?.op === "add" ? added.label : "another device";
}

async function takeList(links: unknown, from: "relay" | "channel"): Promise<boolean> {
  const device = saved?.device;
  if (!device || !Array.isArray(links)) return false;
  if (continuesList(device.links, links)) {
    if (from === "relay" && links.length === device.links.length) sayTwoLists(false);
    return false;
  }
  const read = await readDeviceList(links);
  if (!read.ok || read.list.person !== device.person.pk || saved?.device !== device) return false;
  const was = listsOf(device);
  const lists = [links as DeviceLink[], was.links, ...was.branches];
  if (standingIn(lists, device.key.pk) === "removed") {
    const relay = saved.relay;
    stopAll();
    saved = { relay, person: null, seats: [], device: null };
    post({ type: "removed", by: removerIn(lists, read.list.person, device.key.pk) });
    return false;
  }
  if (from === "relay") sayTwoLists(!continuesList(links, device.links));
  const set = joinList(was, links as DeviceLink[], device.key.pk);
  if (set === was) return false;
  keep({ ...saved, device: { ...device, links: set.links, ...(set.branches.length ? { branches: set.branches } : {}) } });
  return true;
}

const roomOfSeat = (s: ChannelIdentityView): string | null => {
  if (s.roomId) return s.roomId;
  try {
    return s.code ? decodeJoinCode(s.code).roomId : null;
  } catch {
    // A seat whose code doesn't decode matches no channel in the book.
    return null;
  }
};

class RoundOver extends Error {}

function check(current: () => boolean): void {
  if (!current()) throw new RoundOver();
}

async function during<T>(current: () => boolean, work: Promise<T>): Promise<T> {
  const got = await work.catch((err: unknown) => {
    check(current);
    throw err;
  });
  check(current);
  return got;
}

function followBookSoon(): void {
  if (bookRun) return;
  const run = followBook()
    .catch((err: unknown) => {
      if (!(err instanceof RoundOver)) post({ type: "log", line: `channel book: ${said(err)}` });
      else if (bookRun === run) bookAgain = true;
    })
    .finally(() => {
      if (bookRun !== run) return;
      bookRun = null;
      if (bookAgain) followBookSoon();
    });
  bookRun = run;
}

function checkBooks(on: boolean): void {
  if (bookTimer) clearInterval(bookTimer);
  bookTimer = on && saved?.device ? setInterval(followBookSoon, BOOK_EVERY_MS) : null;
}

async function readBooks(ring: Keyring, relay: string, key: Identity, person: string): Promise<BookAnswer | null> {
  try {
    return await bookClient(relay, key, person, timedFetch).read();
  } catch (err) {
    if (err instanceof BookRefused && err.links) await taken(ring, err.links, "relay");
    throw err;
  }
}

const refusedForGood = (err: unknown): boolean => err instanceof ChannelGone || (err instanceof RelayError && err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429);

function noteJoin(room: string, join: BookJoin | null): void {
  if (saved) keep({ ...saved, joins: [...(saved.joins ?? []).filter((j) => j.room !== room), ...(join ? [join] : [])] });
}

async function askToJoin(ring: Keyring, sameList: () => boolean, c: { label: string; code: string }, room: string | null, name: string): Promise<void> {
  if (!room) return;
  const here = () => keyring === ring;
  bookAsked.add(room);
  const sent = saved?.joins?.find((j) => j.kind === "sent" && j.room === room);
  const key = sent?.kind === "sent" ? sent.key : await during(here, generateIdentity(name));
  noteJoin(room, { kind: "sent", room, key });
  try {
    await during(
      here,
      ring.requestJoin(c.code, key.name, key, () => check(sameList)),
    );
    noteJoin(room, null);
    watchJoins();
  } catch (err) {
    if (err instanceof RoundOver) {
      if (here()) bookAsked.delete(room);
      throw err;
    }
    if (err instanceof RelayError && err.tag === "Denied") noteJoin(room, { kind: "refused", room });
    else if (refusedForGood(err)) noteJoin(room, null);
    else bookAsked.delete(room);
    post({ type: "log", line: `couldn't ask to join ${c.label}: ${said(err)}` });
  }
}

async function followBook(): Promise<void> {
  bookAgain = false;
  const ring = keyring;
  const mine = saved?.device;
  if (!ring || !mine?.key.xsk || !saved) return;
  const here = () => keyring === ring;
  const got = await during(here, readBooks(ring, saved.relay, mine.key, mine.person.pk));
  if (!got) return;
  if (got.links) await during(here, taken(ring, got.links, "relay"));
  const device = saved?.device;
  if (!device) return;
  const sameList = () => here() && saved?.device === device;
  const lists = listsOf(device);
  if (deniedIn(lists, device.key.pk)) return;
  const list = await during(sameList, readListSet(lists.links, lists.branches));
  if (!list) return;
  const books: ChannelBook[] = [];
  for (const slot of got.slots) {
    if ((bookSeen.get(slot.device) ?? -Infinity) > slot.at) continue;
    const book = await during(sameList, openBook(device.key, slot, list));
    if (!book) continue;
    bookSeen.set(slot.device, book.at);
    books.push(book);
  }
  const name = handleFor(device.person.name);
  for (const entry of followBooks(books).values()) {
    const seat = seats().find((s) => roomOfSeat(s) === entry.room);
    if ("left" in entry) {
      if (seat?.code && !(seat.at && seat.at > entry.at)) hideSeat(seat, entry.at);
      continue;
    }
    const tucked = saved.hidden?.find((h) => roomOfSeat(h.seat) === entry.room);
    if (tucked && !seat && entry.at > tucked.at) {
      showSeat(ring, tucked);
      continue;
    }
    if (seat || tucked || bookAsked.has(entry.room) || saved.joins?.some((j) => j.kind === "refused" && j.room === entry.room)) continue;
    await during(sameList, askToJoin(ring, sameList, entry, entry.room, name));
  }
  for (const tucked of saved.hidden ?? []) {
    if (await during(sameList, leftForReal(sameList, tucked.seat, device.person.pk, saved.relay))) forgetHidden(tucked.seat);
  }
  watchJoins();
}

async function leftForReal(current: () => boolean, seat: ChannelIdentityView, person: string, relay: string): Promise<boolean> {
  const access = channelAccess(seat);
  if (!access) return true;
  const ch = new Channel(access, relay, { name: seat.idName ?? seat.label, pk: seat.pk, sk: seat.sk });
  try {
    const members = await during(current, ch.members());
    const mine = (m: Member) => m.person === person || personOf(m, members) === `person:${person}`;
    if (members.some((m) => m.active && mine(m) && m.pk !== seat.pk && m.device?.as !== "phone")) return false;
    await during(current, ch.leave());
  } catch (err) {
    if (err instanceof RoundOver) throw err;
    if (!(err instanceof ChannelGone)) {
      post({ type: "log", line: `couldn't check ${seat.label}: ${said(err)}` });
      return false;
    }
  }
  return true;
}

function forgetHidden(seat: ChannelIdentityView): void {
  if (!saved) return;
  if (seat.code) post({ type: "left", code: seat.code });
  keep({ ...saved, hidden: (saved.hidden ?? []).filter((h) => h.seat.code !== seat.code) });
  const room = roomOfSeat(seat);
  if (room) bookAsked.delete(room);
}

function hideSeat(seat: ChannelIdentityView, at: number): void {
  const code = seat.code;
  if (!saved || !code) return;
  drop(code);
  keep({ ...saved, seats: saved.seats.filter((c) => c.code !== code), hidden: [...(saved.hidden ?? []).filter((h) => h.seat.code !== code), { at, seat }] });
}

function showSeat(ring: Keyring, tucked: HiddenSeat): void {
  if (!saved) return;
  const code = tucked.seat.code;
  keep({ ...saved, seats: [...saved.seats, tucked.seat], hidden: (saved.hidden ?? []).filter((h) => h.seat.code !== code) });
  openRoom(ring, tucked.seat);
}

const asking = (s: ChannelIdentityView): boolean => !!s.code && !!s.requestId && !s.access;

function watchJoins(): void {
  if (joinsTimer || !seats().some(asking)) return;
  joinsTimer = setInterval(() => void checkJoins(), JOINS_EVERY_MS);
}

async function checkJoins(): Promise<void> {
  const ring = keyring;
  if (!ring) return;
  for (const code of seats()
    .filter(asking)
    .map((s) => s.code!)) {
    const got = await ring.joinStatus(code).catch(() => null);
    if (keyring !== ring || !got || got.status === "pending") continue;
    if (got.status === "denied") {
      const refused = seats().find((c) => c.code === code);
      const room = refused ? roomOfSeat(refused) : null;
      if (saved) keep({ ...saved, seats: saved.seats.filter((c) => c.code !== code) });
      if (room) noteJoin(room, { kind: "refused", room });
      continue;
    }
    const seat = seats().find((c) => c.code === code && !!c.access);
    if (seat) openRoom(ring, seat);
  }
  if (keyring === ring && !seats().some(asking) && joinsTimer) {
    clearInterval(joinsTimer);
    joinsTimer = null;
  }
}

function room(code: string): Room {
  const r = rooms.get(code);
  if (!r) throw new Error("this phone isn't in that channel");
  return r;
}

function asker(): Asker {
  const person = saved?.person;
  if (saved?.device && !person) throw new Error("this phone signed in without your person key: manage your computers from Channels on your computer");
  if (!saved || !person) throw new Error("sign in on this phone first");
  return { signer: person, person: person.pk, relay: saved.relay };
}

function valueOf<T>(got: FromMachine<T>): T {
  if (!got.ok) throw new Error(got.detail);
  return got.value;
}

async function listComputers(): Promise<PairedComputer[]> {
  const listed = valueOf(await personMachines(asker()));
  computers = new Map(listed.map((c) => [c.key, c]));
  computersKnown = true;
  return listed;
}

const pause = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
  });

const said = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function within<T>(work: Promise<T>, ms: number, who: string, stop: AbortController): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const cancelled = () => (clearTimeout(timer), reject(new Error("signing in was cancelled")));
    const timer = setTimeout(() => {
      stop.signal.removeEventListener("abort", cancelled);
      const s = Math.ceil(ms / 1000);
      reject(new Error(`${who} didn't answer in ${s} second${s === 1 ? "" : "s"}: check the connection, then sign in again`));
      stop.abort();
    }, ms);
    if (stop.signal.aborted) return cancelled();
    stop.signal.addEventListener("abort", cancelled, { once: true });
    work.then(
      (value) => (clearTimeout(timer), stop.signal.removeEventListener("abort", cancelled), resolve(value)),
      (err: unknown) => (clearTimeout(timer), stop.signal.removeEventListener("abort", cancelled), reject(err)),
    );
  });
}

const viaHost: SignInFetch = (url, init) =>
  new Promise<Response>((resolve, reject) => {
    const signal = init.signal;
    if (signal?.aborted) return reject(new Error("sign-in was stopped"));
    const id = ++fetchSeq;
    const stopped = () => (clearTimeout(timer), fetches.delete(id), reject(new Error("sign-in was stopped")));
    const timer = setTimeout(() => {
      fetches.delete(id);
      signal?.removeEventListener("abort", stopped);
      post({ type: "log", line: "sign-in: no answer from the sign-in service, asking again" });
      reject(new Error("the sign-in service didn't answer"));
    }, HOST_FETCH_MS);
    signal?.addEventListener("abort", stopped, { once: true });
    fetches.set(id, (got) => {
      clearTimeout(timer);
      fetches.delete(id);
      signal?.removeEventListener("abort", stopped);
      if ("error" in got) reject(new Error(got.error));
      else resolve(new Response(got.body, { status: got.status }));
    });
    post({ type: "fetch", id, url, body: typeof init.body === "string" ? init.body : "" });
  });

function fetched(json: string): void {
  const got = JSON.parse(json) as Fetched;
  fetches.get(got.id)?.(got);
}

interface DeviceSignIn {
  url: string;
  code: string;
}

interface RelayConfig {
  dev?: boolean;
  githubSignIn?: boolean;
  githubClientId?: string;
}

async function readConfig(relay: string, signal: AbortSignal): Promise<RelayConfig> {
  const res = await fetch(new URL("/v1/config", relay), { signal }).catch((err: unknown) => {
    throw new Error(`couldn't reach ${relay}: ${said(err)}`);
  });
  if (!res.ok) throw new Error(`${relay} returned ${res.status}`);
  return (await res.json()) as RelayConfig;
}

async function relaySignIn(relay: string, user: string | undefined, stop: AbortController, waitMs: number): Promise<{ start: DeviceSignIn | null; token: Promise<string> }> {
  const signal = stop.signal;
  post({ type: "log", line: `sign-in: asking ${relay} how to sign in` });
  const config = await within(readConfig(relay, signal), waitMs, relay, stop);
  if (config.dev) {
    const name = (user ?? "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64);
    if (!name) throw new Error("this relay takes dev sign-in: give the name your computer's app signed in with");
    return { start: null, token: Promise.resolve(`dev:${name}`) };
  }
  if (!config.githubSignIn || !config.githubClientId) throw new Error(`${relay} has no sign-in, so this phone can't join your devices there`);
  return githubSignIn(config.githubClientId, stop, waitMs);
}

async function githubSignIn(clientId: string, stop: AbortController, waitMs: number): Promise<{ start: DeviceSignIn; token: Promise<string> }> {
  const signal = stop.signal;
  const via: SignInFetch = handler() ? viaHost : fetch;
  post({ type: "log", line: `sign-in: starting GitHub${handler() ? " through the app" : ""}` });
  const opened = startDevice(clientId, via, signal).catch((err: unknown) => {
    throw new Error(signal.aborted ? said(err) : `couldn't reach GitHub's sign-in: ${said(err)}`);
  });
  const start = await within(opened, waitMs, "GitHub's sign-in", stop);
  const token = pollToken(clientId, start, { fetch: via, sleep: (ms) => pause(ms, signal), now: Date.now, signal });
  token.catch(() => {});
  post({ type: "log", line: "sign-in: page ready" });
  return { start: { url: start.url, code: start.userCode }, token };
}

async function enrollCancel(): Promise<void> {
  opening?.abort();
  opening = null;
  const e = enrolling;
  enrolling = null;
  if (!e) return;
  e.stop.abort();
  await e.enrollee.cancel();
}

async function enrollBegin(relay: string, label: string, os: string, user?: string, waitMs = OPEN_WAIT_MS): Promise<EnrollStart> {
  await enrollCancel();
  if (saved?.device) throw new Error("this phone is already one of your devices");
  const stop = new AbortController();
  opening = stop;
  const signIn = await relaySignIn(relay, user, stop, waitMs).finally(() => {
    if (opening === stop) opening = null;
  });
  const e: Enrolling = {
    relay,
    token: signIn.token,
    device: null,
    grant: null,
    stop,
    asked: null,
    enrollee: createEnrollee({
      relayUrl: () => relay,
      token: () => e.token,
      who: () => saved?.device?.person ?? (saved?.person ? { name: saved.person.name, pk: saved.person.pk, xpk: saved.person.xpk } : null),
      enrolled: (grant, device) => {
        e.grant = grant;
        e.device = device;
      },
      label: () => label,
      os: () => os,
      as: "phone",
    }),
  };
  enrolling = e;
  return { url: signIn.start?.url ?? null, code: signIn.start?.code ?? "" };
}

async function enrollStage(e: Enrolling, until: (st: EnrollStatusView) => boolean): Promise<EnrollStatusView> {
  for (;;) {
    const st = await e.enrollee.status();
    if (enrolling !== e || !st) throw new Error("signing in was cancelled");
    if (st.stage === "gone") {
      enrolling = null;
      throw new Error("your computer turned this phone away, or the ask ran out: sign in again");
    }
    if (until(st) || st.stage === "check") return st;
    await pause(ENROLL_EVERY_MS, e.stop.signal);
  }
}

async function askComputer(e: Enrolling): Promise<void> {
  await e.token;
  if (enrolling !== e) throw new Error("signing in was cancelled");
  post({ type: "log", line: "sign-in: signed in, asking your computer" });
  await e.enrollee.begin();
}

async function enrollAsk(): Promise<null> {
  const e = enrolling;
  if (!e) throw new Error("signing in hasn't started");
  e.asked ??= askComputer(e);
  await e.asked;
  return null;
}

async function enrollWait(): Promise<{ digits: string }> {
  const e = enrolling;
  if (!e) throw new Error("signing in hasn't started");
  await enrollAsk();
  const st = await enrollStage(e, (s) => s.stage === "digits");
  return { digits: st.stage === "digits" ? st.digits : "" };
}

async function enrollCheck(): Promise<EnrollPersonView> {
  const e = enrolling;
  if (!e) throw new Error("signing in hasn't started");
  await enrollAsk();
  const st = await enrollStage(e, (s) => s.stage === "check");
  if (st.stage !== "check") throw new Error("your computer didn't send your person");
  return st.person;
}

async function enrollFinish(): Promise<Saved> {
  const e = enrolling;
  if (!e) throw new Error("signing in hasn't started");
  await e.enrollee.keep();
  if (enrolling !== e) throw new Error("signing in was cancelled, so this phone kept nothing");
  enrolling = null;
  if (saved?.device) throw new Error("this phone is already one of your devices, so it kept nothing");
  const { grant, device } = e;
  if (!grant || !device?.xpk || !device.xsk) throw new Error("the grant came without this phone's keys: sign in again");
  const key = { name: device.name, pk: device.pk, sk: device.sk, xpk: device.xpk, xsk: device.xsk };
  const held = saved?.relay === grant.relay ? saved.seats : [];
  start({ relay: grant.relay, person: null, device: { key, links: grant.links, person: grant.person }, seats: held });
  keep(saved!);
  const ring = keyring!;
  const roomFor = (c: { label: string; code: string }) => roomOfSeat({ label: c.label, pk: "", sk: "", code: c.code });
  for (const c of grant.channels) {
    const room = roomFor(c);
    if (room) bookAsked.add(room);
  }
  const name = handleFor(grant.person.name);
  const granted = saved!.device;
  const sameList = () => keyring === ring && saved?.device === granted;
  try {
    for (const c of grant.channels.filter((c) => !held.some((s) => s.code === c.code))) {
      await during(sameList, askToJoin(ring, sameList, c, roomFor(c), name));
    }
  } catch (err) {
    if (!(err instanceof RoundOver)) throw err;
    if (keyring === ring) {
      for (const c of grant.channels) bookAsked.delete(roomFor(c) ?? "");
      followBookAgain();
    }
  }
  watchJoins();
  return saved!;
}

async function earlier(code: string, place: string, before: number): Promise<OlderView> {
  const view = await room(code).earlier(place, before);
  return { ...view, error: view.error && withoutPurchaseLinks(view.error) };
}

async function handle(ask: Ask): Promise<unknown> {
  switch (ask.op) {
    case "start":
      return start(ask.saved, ask.kept ?? {}, ask.late ?? {});
    case "signOut": {
      const was = saved;
      start({ relay: ask.relay, person: null, seats: [] });
      if (!was) return [];
      void unregisterLive(was.relay, was.seats);
      return unregisterPush(was.relay, was.seats);
    }
    case "enrollBegin":
      return enrollBegin(ask.relay, ask.label, ask.os, ask.user, ask.waitMs);
    case "enrollAsk":
      return enrollAsk();
    case "enrollWait":
      return enrollWait();
    case "enrollCheck":
      return enrollCheck();
    case "enrollFinish":
      return enrollFinish();
    case "enrollCancel":
      await enrollCancel();
      return null;
    case "send":
      return room(ask.code).send(ask.body, ask.re, ask.imgs ?? [], ask.place ?? null, ask.line);
    case "image":
      return room(ask.code).image(ask.seq, ask.index);
    case "answer":
      return room(ask.code).answer(ask.seq, ask.text, ask.saidOpen, ask.imgs, ask.line);
    case "answerStep":
      return room(ask.code).answerStep(ask.seq, ask.reply);
    case "react":
      return room(ask.code).react(ask.seq, ask.emoji);
    case "card":
      rooms.get(ask.code)?.card(ask);
      return null;
    case "approve":
      return room(ask.code).approve(ask.task, ask.press);
    case "sendBack":
      return room(ask.code).sendBack(ask.task, ask.why, ask.press);
    case "allow":
      return room(ask.code).allow(ask.id, ask.allow);
    case "letIn":
      await room(ask.code).letIn(ask.id);
      return null;
    case "askReport":
      return room(ask.code).askReport(ask.place);
    case "turnAway":
      await room(ask.code).turnAway(ask.id);
      return null;
    case "approveSpec":
      return room(ask.code).approveSpec(ask.ask, ask.v);
    case "open":
      room(ask.code).open(ask.place);
      return null;
    case "read":
      room(ask.code).read(ask.place);
      return null;
    case "older":
      return earlier(ask.code, ask.place, ask.before);
    case "placeOf":
      return moves.find(() => room(ask.code).placeOf(ask.seq));
    case "stay":
      moves.stay();
      return null;
    case "marks":
      return room(ask.code).marks(ask.marks, ask.write);
    case "nudge":
      keyring?.nudge();
      for (const r of rooms.values()) r.nudge();
      followBookSoon();
      return null;
    case "missed":
      for (const r of rooms.values()) r.tellAgain();
      return null;
    case "front":
      checkBooks(ask.on);
      return null;
    case "push":
      return saved ? registerPush(saved.relay, seats(), ask.token, ask.sandbox) : [];
    case "liveToken":
      return saved ? registerLive(saved.relay, seats(), ask) : [];
    case "liveKeys":
      return liveKeys(seats());
    case "liveOff":
      return saved ? unregisterLive(saved.relay, seats()) : [];
  }
}

async function ask(json: string): Promise<string> {
  let reply: Reply;
  try {
    reply = { ok: true, value: (await handle(JSON.parse(json) as Ask)) ?? null };
  } catch (e) {
    const more =
      e instanceof ChangedError
        ? { changed: e.changed }
        : e instanceof SentError
          ? { unsure: e.unsure }
          : e instanceof LaterError
            ? { later: { waits: e.waits, who: e.who, why: withoutPurchaseLinks(e.why) } }
            : {};
    reply = { ok: false, error: withoutPurchaseLinks(e instanceof Error ? e.message : String(e)), sent: e instanceof SentError, ...more };
  }
  return JSON.stringify(reply);
}

function listen(next: (p: Push) => void): void {
  sink = next;
}

Object.assign(globalThis, { kiwi: { ask, listen, fetched } });
