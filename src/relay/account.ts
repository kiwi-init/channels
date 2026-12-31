import { AUTH_SKEW_MS, verifyRequest } from "@kiwi/core/auth.ts";
import { b64url } from "@kiwi/core/crypto.ts";
import type { FreshNotice } from "@kiwi/core/account.ts";
import { addBranch, approvingDevice, continuesList, currentDevice, honouredList, readDeviceList, speaksForPerson, type Device, type DeviceLink, type DeviceList } from "@kiwi/core/devices.ts";
import { heldIn, standingsIn } from "@kiwi/core/device-standings.ts";
import { accountScope, ENROLL_TTL_MS, readEnrollAnswer, readEnrollAsk, revealMatches, type Enrollment } from "@kiwi/core/enroll.ts";
import { canonical } from "@kiwi/core/identity.ts";
import type { ListClaim } from "./book.ts";
import { BadRequest, Conflict, Forbidden, NotFound, SignInRequired, TooLarge, TooMany, Unauthorized } from "./failures.ts";
import { readCapped } from "./http.ts";
import { HUMAN_HEADER, type HumanAuth } from "./human.ts";
import { corsPreflight, withCors } from "./mailbox.ts";
import { errorResponse } from "./room/http.ts";
import { requestToken } from "./room/auth.ts";

export const ACCOUNT_ASKS_PER_MINUTE = 5;
const LIST_MAX_BYTES = 768 * 1024;
const ASK_MAX_BYTES = 4096;
export const FRESH_WAIT_MS = 7 * 24 * 3_600_000;
export const FRESH_EVERY_MS = 24 * 3_600_000;

interface FreshStart extends FreshNotice {
  links: DeviceLink[];
  device: string;
}

export interface FreshRecord {
  pending: FreshStart | null;
  lastAt: number;
}

export interface AccountNote {
  person: string;
  early: boolean;
  told: number;
  lists?: string;
}

export const earlyNote = (first: DeviceLink): AccountNote => ({ person: first.person, early: true, told: 0 });

export interface AccountStore {
  note(user: string): Promise<AccountNote | null>;
  setNote(user: string, note: AccountNote): Promise<void>;
  claimPerson(person: string, claim: ListClaim): Promise<void>;
  links(user: string): Promise<unknown[]>;
  extend(user: string, from: number, links: DeviceLink[]): Promise<boolean>;
  branches(user: string): Promise<DeviceLink[][]>;
  setBranches(user: string, next: DeviceLink[][], prev: DeviceLink[][]): Promise<boolean>;
  enrollment(user: string): Promise<Enrollment | null>;
  setEnrollment(user: string, next: Enrollment | null, prev: Enrollment | null): Promise<boolean>;
  revoke(keys: string[]): Promise<void>;
  tellComputers(keys: string[], links: DeviceLink[]): Promise<void>;
  tellLists(account: string, person: string, lists: DeviceLink[][]): Promise<void>;
  fresh(user: string): Promise<FreshRecord | null>;
  setFresh(user: string, next: FreshRecord, prev: FreshRecord | null): Promise<boolean>;
  startOver(user: string, start: FreshStart): Promise<boolean>;
}

const PATH = /^\/v1\/account(?:\/fresh(?:\/([A-Za-z0-9_-]{22}))?|\/ask(?:\/([A-Za-z0-9_-]{22})(?:\/(answer|reveal))?)?)?$/;
const FRESH_PATH = "/v1/account/fresh";

export const isAccountPath = (pathname: string): boolean => PATH.test(pathname);

const NO_APPROVER = "no app of this account can approve a device yet: sign in on your first app";

const enrollmentLive = (e: Enrollment | null, now: number): Enrollment | null => (e && e.at + ENROLL_TTL_MS > now ? e : null);

export const sameEnrollment = (a: Enrollment | null, b: Enrollment | null): boolean => (a === null ? b === null : b !== null && canonical(a) === canonical(b));

export const sameFresh = (a: FreshRecord | null, b: FreshRecord | null): boolean => (a === null ? b === null : b !== null && canonical(a) === canonical(b));

const noticeOf = (s: FreshStart): FreshNotice => ({ id: s.id, at: s.at, ends: s.ends, label: s.label, os: s.os });

const refuse = (err: unknown): Response => withCors(errorResponse(err));
const answer = (data: unknown, status = 200): Response => withCors(Response.json(data, { status }));
const done = (): Response => withCors(new Response(null, { status: 204 }));

function parse(text: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    // Not JSON: refused as a bad request by the caller.
    return null;
  }
}

export async function accountUser(req: Request, human: HumanAuth | null): Promise<string | Response> {
  if (!human) return refuse(new NotFound({ message: "this relay has no sign-in, so it keeps no accounts" }));
  const user = await human.verify(req.headers.get(HUMAN_HEADER) ?? "");
  return user ?? refuse(new SignInRequired({ message: "sign in to reach your account" }));
}

const removedIn = (lists: readonly (readonly DeviceLink[])[]): string[] => [...standingsIn(lists)].flatMap(([pk, standing]) => (standing === "removed" ? [pk] : []));

const revokedOn = (links: readonly DeviceLink[]): Set<string> => new Set(links.flatMap((l) => (l.op === "revoke" ? [l.device] : [])));

export const sameBranches = (a: readonly DeviceLink[][], b: readonly DeviceLink[][]): boolean =>
  a.length === b.length && a.every((l, i) => l.length === b[i]!.length && l.every((x, at) => x.sig === b[i]![at]!.sig));

async function keepBranch(store: AccountStore, user: string, list: DeviceList, links: DeviceLink[], branches: DeviceLink[][], given: DeviceLink[], knowsBeside: boolean): Promise<Response> {
  const held = branches.some((b) => continuesList(b, given));
  const next = held ? branches : addBranch(links, branches, given);
  if (!next) return refuse(given.length < links.length ? new Conflict({ message: "a newer device list is already kept" }) : new Conflict({ message: "that list doesn't extend the one kept" }));
  if (!held && !(await store.setBranches(user, next, branches))) return refuse(new Conflict({ message: "the device list changed meanwhile; read it and try again" }));
  await tellPerson(store, user, list, links);
  if (!held && given.some((l) => l.pk === list.person && !links.some((k) => k.sig === l.sig))) await dropFresh(store, user);
  const named = revokedOn(given);
  const before = new Set(removedIn([links, ...branches]));
  const cut = removedIn([links, ...next]).filter((pk) => named.has(pk) || !before.has(pk));
  if (cut.length) await store.revoke(cut);
  return knowsBeside ? answer({ kept: "branch" }, 202) : refuse(new Conflict({ message: "that list doesn't extend the one kept" }));
}

const approver = (list: DeviceList | null, pk: string, now: number): Device | null => (list ? approvingDevice(list, pk, now) : null);

async function kept(store: AccountStore, user: string): Promise<{ links: unknown[]; list: DeviceList | null }> {
  const links = await store.links(user);
  if (!links.length) return { links, list: null };
  const read = await readDeviceList(links);
  if (!read.ok) throw new Error(`a kept device list doesn't hold up: ${read.why}`);
  return { links, list: read.list };
}

async function tellPerson(store: AccountStore, user: string, list: DeviceList, links: unknown[]): Promise<void> {
  try {
    const known = await store.note(user);
    const note = known?.person === list.person ? known : { person: list.person, early: false, told: 0 };
    const lists = [links as DeviceLink[], ...(await store.branches(user))];
    const heads = lists.map((l) => l.at(-1)!.sig).join(" ");
    if (note.told === links.length && note.lists === heads) return;
    const account = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(user))));
    if (note.told !== links.length) await store.claimPerson(list.person, { account, early: note.early, links });
    await store.tellLists(account, list.person, lists);
    await store.setNote(user, { ...note, told: links.length, lists: heads });
  } catch {
    // The person's record is away: the account answers as always, and its next request tells it again.
  }
}

async function settleFresh(store: AccountStore, user: string, now: number): Promise<void> {
  const start = (await store.fresh(user))?.pending;
  if (!start || start.ends > now) return;
  const { list } = await kept(store, user);
  if (list) await store.revoke(list.devices.map((d) => d.device));
  await store.startOver(user, start);
}

async function dropFresh(store: AccountStore, user: string): Promise<void> {
  const rec = await store.fresh(user);
  if (rec?.pending) await store.setFresh(user, { pending: null, lastAt: rec.lastAt }, rec);
}

async function startFresh(store: AccountStore, user: string, list: DeviceList | null, signer: string, body: Record<string, unknown> | null, now: number): Promise<Response> {
  const raw = body?.["links"];
  if (!Array.isArray(raw) || raw.length !== 1) return refuse(new BadRequest({ message: "a start-over takes {links}: one link, a new person key adding this desktop" }));
  const read = await readDeviceList(raw);
  if (!read.ok) return refuse(new BadRequest({ message: `that device list doesn't hold up: ${read.why}` }));
  const desk = read.list.devices[0]!;
  if (signer !== desk.device) return refuse(new Forbidden({ message: "a desktop starts over for itself" }));
  if (desk.as !== "desktop") return refuse(new BadRequest({ message: "only a desktop starts over" }));
  if (!list) return refuse(new NotFound({ message: "this account has no devices yet, so there's nothing to start over" }));
  const rec = await store.fresh(user);
  if (rec?.pending) {
    if (canonical(rec.pending.links) === canonical(raw)) return answer(noticeOf(rec.pending));
    return refuse(new Conflict({ message: "a start-over is already waiting: it keeps its end time, and a device of this account can cancel it" }));
  }
  if (Math.abs((raw[0] as DeviceLink).at - now) > AUTH_SKEW_MS) return refuse(new BadRequest({ message: "a start-over carries the time it's sent, and this one doesn't" }));
  const used = [list.person, ...list.devices.map((d) => d.device), ...list.revoked];
  if (used.includes(read.list.person) || used.includes(desk.device)) return refuse(new Conflict({ message: "a start-over needs a new person key and a new device key" }));
  if (rec && now - rec.lastAt < FRESH_EVERY_MS) return refuse(new TooMany({ message: "this account started over less than a day ago; try again tomorrow" }));
  const start: FreshStart = {
    id: b64url(crypto.getRandomValues(new Uint8Array(16))),
    at: now,
    ends: now + FRESH_WAIT_MS,
    label: desk.label,
    os: desk.os,
    links: raw as DeviceLink[],
    device: desk.device,
  };
  if (!(await store.setFresh(user, { pending: start, lastAt: now }, rec))) return refuse(new Conflict({ message: "the start-over changed meanwhile; read it and try again" }));
  return answer(noticeOf(start), 202);
}

async function cancelFresh(store: AccountStore, user: string, list: DeviceList | null, held: boolean, signer: string, id: string, now: number): Promise<Response> {
  const rec = await store.fresh(user);
  const start = rec?.pending;
  if (!rec || !start || start.id !== id) return refuse(new NotFound({ message: "that start-over is gone" }));
  const listed = !!list && !held && (signer === list.person || !!currentDevice(list, signer, now));
  if (!listed && signer !== start.device) return refuse(new Forbidden({ message: "only a device of this account cancels a start-over" }));
  if (!(await store.setFresh(user, { pending: null, lastAt: rec.lastAt }, rec))) return refuse(new Conflict({ message: "the start-over changed meanwhile; read it and try again" }));
  return done();
}

export async function onAccountHttp(
  req: Request,
  store: AccountStore,
  user: string,
  opts: { now?: () => number; perAccount?: (key: string) => boolean | Promise<boolean>; perAddress?: () => boolean | Promise<boolean> } = {},
): Promise<Response | null> {
  const url = new URL(req.url);
  const m = PATH.exec(url.pathname);
  if (!m) return null;
  if (req.method === "OPTIONS") return corsPreflight();
  const now = (opts.now ?? Date.now)();
  const onFresh = url.pathname.startsWith(FRESH_PATH);
  const onAsk = url.pathname !== "/v1/account" && !onFresh;
  const id = m[2];
  const step = m[3];
  const writes = req.method === "PUT" || req.method === "POST";
  const bytes = writes ? await readCapped(req, onAsk || onFresh ? ASK_MAX_BYTES : LIST_MAX_BYTES) : new Uint8Array(0);
  if (bytes === null) return refuse(new TooLarge({ message: "that request is too large for an account route" }));
  if (writes && opts.perAddress && !(await opts.perAddress())) return refuse(new TooMany({ message: "too many account requests from this address; try again in a few minutes" }));
  const body = new TextDecoder().decode(bytes);
  await settleFresh(store, user, now);
  const { links, list } = await kept(store, user);
  if (list) await tellPerson(store, user, list, links);

  if (onFresh && !m[1] && req.method === "GET") {
    const pending = (await store.fresh(user))?.pending;
    return answer({ fresh: pending ? noticeOf(pending) : null });
  }
  const branches = list ? await store.branches(user) : [];
  if (!onAsk && req.method === "GET") return answer({ user, links, ...(branches.length ? { branches } : {}) });

  const token = requestToken(req);
  const signer = token ? await verifyRequest(token, accountScope(user), req.method, url.pathname, body, now) : null;
  if (!signer) return refuse(new Unauthorized({ message: "sign this request for this account and path" }));
  const removed = new Set(removedIn([links as DeviceLink[], ...branches]));
  if (list?.revoked.includes(signer) || removed.has(signer)) return refuse(new Forbidden({ message: "this device was removed from this person's devices" }));

  if (onFresh) {
    if (!m[1] && req.method === "POST") return startFresh(store, user, list, signer, parse(body), now);
    if (m[1] && req.method === "DELETE") return cancelFresh(store, user, list, heldIn(links as DeviceLink[], branches).devices.has(signer), signer, m[1], now);
    return refuse(new NotFound({ message: "not found" }));
  }

  if (!onAsk && req.method === "PUT") {
    const sent = parse(body);
    const raw = sent?.links;
    if (!Array.isArray(raw)) return refuse(new BadRequest({ message: "an account takes {links}, the person's device list" }));
    const read = await readDeviceList(raw);
    if (!read.ok) return refuse(new BadRequest({ message: `that device list doesn't hold up: ${read.why}` }));
    const next = read.list;
    const known = list ? [links as DeviceLink[], ...branches] : [];
    if (!speaksForPerson(honouredList(next, raw as DeviceLink[], known), signer, now))
      return refuse(new Forbidden({ message: "only the person key or an app that approves devices publishes their list" }));
    if (list && next.person !== list.person) return refuse(new Conflict({ message: "this account belongs to another person key" }));
    if (list && !continuesList(raw, links)) {
      if (continuesList(links, raw)) return refuse(new Conflict({ message: "a newer device list is already kept" }));
      return keepBranch(store, user, list, links as DeviceLink[], branches, raw as DeviceLink[], sent?.beside === true);
    }
    if (raw.length === links.length) return done();
    if (!(await store.extend(user, links.length, raw.slice(links.length) as DeviceLink[]))) return refuse(new Conflict({ message: "the device list changed meanwhile; read it and try again" }));
    await tellPerson(store, user, next, raw);
    if ((raw.slice(links.length) as DeviceLink[]).some((l) => l.pk === list?.person)) await dropFresh(store, user);
    const named = revokedOn(raw.slice(links.length) as DeviceLink[]);
    const cut = removedIn([raw as DeviceLink[], ...branches]).filter((pk) => named.has(pk) || !removed.has(pk));
    if (cut.length) await store.revoke(cut);
    const computers = next.devices.filter((d) => d.as === "computer").map((d) => d.device);
    if (computers.length) await store.tellComputers(computers, raw as DeviceLink[]);
    return done();
  }

  const stored = await store.enrollment(user);
  const live = enrollmentLive(stored, now);

  if (!id && req.method === "POST") {
    const ask = readEnrollAsk(parse(body)?.ask);
    if (!ask) return refuse(new BadRequest({ message: "an ask takes {ask}: device, dxpk, label, os, as, at and commit" }));
    if (signer !== ask.device) return refuse(new Forbidden({ message: "a device asks to join for itself" }));
    if (!list) return refuse(new NotFound({ message: NO_APPROVER }));
    if (list.revoked.includes(ask.device)) return refuse(new Forbidden({ message: "this device was removed from this person's devices" }));
    if (list.devices.some((d) => d.device === ask.device)) return refuse(new Conflict({ message: "this device is already one of this person's" }));
    if (opts.perAccount && !(await opts.perAccount(`account:${user}`))) return refuse(new TooMany({ message: "too many asks for this account; try again in a minute" }));
    const fresh: Enrollment = { id: b64url(crypto.getRandomValues(new Uint8Array(16))), at: now, ask };
    if (!(await store.setEnrollment(user, fresh, stored))) return refuse(new Conflict({ message: "another ask arrived meanwhile; try again" }));
    return answer({ id: fresh.id }, 202);
  }

  const asker = !!live && signer === live.ask.device;
  const app = approver(list && honouredList(list, links as DeviceLink[], branches), signer, now);

  if (!id && req.method === "GET") {
    if (!live) return refuse(new NotFound({ message: "no device is asking to join this account" }));
    if (!asker && !app) return refuse(new Forbidden({ message: "only the asking device or an app that approves devices reads the ask" }));
    return answer(live);
  }

  if (!id) return refuse(new NotFound({ message: "not found" }));
  if (!live || live.id !== id) return refuse(new NotFound({ message: "that ask is gone" }));

  if (!step && req.method === "DELETE") {
    if (!asker && !app) return refuse(new Forbidden({ message: "only the asking device or an app that approves devices turns an ask away" }));
    if (!(await store.setEnrollment(user, null, stored))) return refuse(new Conflict({ message: "the ask changed meanwhile; read it and try again" }));
    return done();
  }

  if (step === "answer" && req.method === "PUT") {
    if (!app) return refuse(new Forbidden({ message: "only an app that approves devices answers an ask" }));
    const given = readEnrollAnswer(parse(body));
    if (!given || given.device !== app.device || given.dxpk !== app.dxpk)
      return refuse(new BadRequest({ message: "an answer takes {device, dxpk, nonce}: the answering app's own keys and a fresh nonce" }));
    if (live.answer) return refuse(new Conflict({ message: "that ask was already answered" }));
    if (!(await store.setEnrollment(user, { ...live, answer: { ...given, at: now } }, stored))) return refuse(new Conflict({ message: "the ask changed meanwhile; read it and try again" }));
    return done();
  }

  if (step === "reveal" && req.method === "PUT") {
    if (!asker) return refuse(new Forbidden({ message: "only the asking device reveals its nonce" }));
    if (!live.answer) return refuse(new Conflict({ message: "an app answers before the device reveals" }));
    if (live.reveal) return refuse(new Conflict({ message: "that ask was already revealed" }));
    const nonce = parse(body)?.nonce;
    if (typeof nonce !== "string" || !(await revealMatches(live.ask, nonce))) return refuse(new BadRequest({ message: "that nonce doesn't match the ask's commitment" }));
    if (!(await store.setEnrollment(user, { ...live, reveal: { nonce, at: now } }, stored))) return refuse(new Conflict({ message: "the ask changed meanwhile; read it and try again" }));
    return done();
  }

  return refuse(new NotFound({ message: "not found" }));
}
