import { accountClient, AccountError, type AccountClient, type FreshNotice } from "@kiwi/core/account.ts";
import { AUTH_SKEW_MS } from "@kiwi/core/auth.ts";
import { BookRefused, bookClient, bookReaders, nextEntries, openBook, sealBook, type BookEntry } from "@kiwi/core/book.ts";
import {
  addBranch,
  adoptList,
  approvingDevice,
  certUntil,
  continuesList,
  currentDevice,
  DEVICE_BRANCHES_MAX,
  dueForRenewal,
  joinList,
  listedComputer,
  nextLink,
  readDeviceList,
  readListSet,
  rootLink,
  runnerHosts,
  type DeviceLink,
  type DeviceLinkBody,
  type DeviceList,
  type ListSet,
} from "@kiwi/core/devices.ts";
import { standingIn } from "@kiwi/core/device-standings.ts";
import { askToEnroll, enrollDigits, enrollMailbox, enrollNonce, readEnrollGrant, revealMatches, sameAsk, type EnrollAsk, type EnrollGrant, type Enrollment } from "@kiwi/core/enroll.ts";
import { canonical, generateIdentity, withExchangeKey, type Identity } from "@kiwi/core/identity.ts";
import { personFingerprint } from "@kiwi/core/fingerprint.ts";
import { MailboxError, type Mailbox } from "@kiwi/core/mailbox.ts";
import { inlineText } from "@kiwi/core/names.ts";
import { certifyMachine } from "@kiwi/core/person.ts";
import type {
  ComputerView,
  DeviceNewsView,
  DeviceView,
  EnrollAskView,
  EnrollConfirmView,
  EnrollKeptView,
  EnrollPersonView,
  EnrollStatusView,
  PublicPerson,
  StartOverView,
  UnsentList,
} from "./bridge.ts";
import { SIGN_IN_CHANGED, signIns, type SignIns, type SignInTurn } from "./sign-ins.ts";
import { timedFetch } from "./within.ts";

const TRIES = 3;
const RENEW_EVERY_MS = 6 * 3_600_000;
const SEND_BESIDE_EVERY_MS = 5 * 60_000;
const START_OVER_EVERY_MS = 5 * 60_000;

interface Session {
  client: AccountClient;
  device: Identity;
  current: () => Promise<string>;
}

class AnotherPerson extends Error {
  constructor(readonly at: Session) {
    super("this sign-in already belongs to another Channels person key");
    this.name = "AnotherPerson";
  }
}

export interface StartedOver {
  account: string;
  login: string;
  link: DeviceLink;
  id: string | null;
  over: boolean;
}

export interface DeviceHostDeps {
  relayUrl: () => string;
  signIns?: SignIns;
  token: () => Promise<string | null>;
  person: () => Identity | null;
  who: () => PublicPerson | null;
  device: () => Identity | null;
  saveDevice: (d: Identity) => void;
  links: () => DeviceLink[];
  branches?: () => DeviceLink[][];
  saveLinks: (links: DeviceLink[], branches: DeviceLink[][]) => void;
  channels: () => { label: string; code: string }[];
  forgotten?: () => readonly string[];
  login?: () => string;
  started?: () => StartedOver | null;
  saveStarted?: (s: StartedOver | null) => void;
  reachable?: () => Promise<boolean>;
  computer?: (c: ComputerView) => void;
  label: () => string;
  os: () => string;
  wipe: () => void;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export interface DeviceHost {
  poll(): Promise<EnrollAskView | null>;
  share(): Promise<void>;
  answer(id: string): Promise<void>;
  confirm(id: string, digits: string): Promise<EnrollConfirmView>;
  deny(id: string): Promise<void>;
  list(): Promise<DeviceView[] | null>;
  forget(device: string): Promise<void>;
  renew(device: string): Promise<void>;
  news(): Promise<DeviceNewsView | null>;
  startOver(): Promise<void>;
  cancelStartOver(id: string): Promise<void>;
  addComputer(m: { pk: string; xpk: string; label: string; os: string }): Promise<DeviceLink[] | null>;
}

async function readList(links: unknown[]): Promise<DeviceList> {
  const read = await readDeviceList(links);
  if (!read.ok) throw new Error(`your device list doesn't hold up: ${read.why}`);
  return read.list;
}

async function honoured(set: ListSet): Promise<DeviceList> {
  const list = await readListSet(set.links, set.branches);
  return list ?? readList(set.links);
}

const labelIn = (set: ListSet, person: string, pk: string): string => {
  if (pk === person) return "your person key";
  for (const l of [...set.links, ...set.branches.flat()]) if (l.op === "add" && l.device === pk) return l.label;
  return "a device";
};

async function myDevice(deps: Pick<DeviceHostDeps, "device" | "saveDevice">, name: string): Promise<Identity> {
  const held = deps.device();
  if (held?.xsk) return held;
  const made = await withExchangeKey(await generateIdentity(name));
  deps.saveDevice(made);
  return made;
}

interface Heard {
  kept: DeviceLink[];
  theirs: DeviceList;
  branches: DeviceLink[][];
}

class Beside extends Error {}

function checkedDeps(deps: DeviceHostDeps, turn: SignInTurn): DeviceHostDeps {
  return new Proxy(deps, {
    get(all, name) {
      turn.check();
      return Reflect.get(all, name);
    },
  });
}

const checkedFetch = (send: typeof fetch, turn: SignInTurn): typeof fetch =>
  Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      turn.check();
      const res = await send(input, init);
      turn.check();
      return res;
    },
    { preconnect: send.preconnect },
  );

export function createDeviceHost(deps: DeviceHostDeps): DeviceHost {
  const turns = deps.signIns ?? signIns();
  let mine: { turn: SignInTurn; host: DeviceHost } | null = null;
  const run = async <T>(work: (host: DeviceHost) => Promise<T>): Promise<T> => {
    const turn = turns.now();
    if (mine?.turn !== turn) mine = { turn, host: signedInHost(checkedDeps(deps, turn), (send) => checkedFetch(send, turn)) };
    const got = await work(mine.host);
    turn.check();
    return got;
  };
  return {
    poll: () => run((h) => h.poll()),
    share: () =>
      run((h) => h.share()).catch(() => {
        // The sign-in changed while the list was on its way: the next poll sends it for the new one.
      }),
    answer: (id) => run((h) => h.answer(id)),
    confirm: (id, digits) => run((h) => h.confirm(id, digits)),
    deny: (id) => run((h) => h.deny(id)),
    list: () => run((h) => h.list()),
    forget: (device) => run((h) => h.forget(device)),
    renew: (device) => run((h) => h.renew(device)),
    news: () => run((h) => h.news()),
    startOver: () => run((h) => h.startOver()),
    cancelStartOver: (id) => run((h) => h.cancelStartOver(id)),
    addComputer: (m) => run((h) => h.addComputer(m)),
  };
}

function signedInHost(deps: DeviceHostDeps, through: (send: typeof fetch) => typeof fetch): DeviceHost {
  const now = deps.now ?? Date.now;
  const requests = new Map<string, { ask: EnrollAsk; ours: { nonce: string; tries: number } | null }>();
  const ended = new Set<string>();
  let synced: (Session & { relay: string; token: string }) | null = null;
  let removed: DeviceNewsView["removed"] = null;
  let renewedAt = -Infinity;
  let relayed: { as: string; branches: DeviceLink[][] } = { as: "", branches: [] };
  const sentAt = new Map<string, number>();
  let shared: { entries: BookEntry[]; key: string; at: number } | null = null;
  let unsent: UnsentList | null = null;
  let sending: Promise<void> = Promise.resolve();
  let blocked = false;
  let account: string | null = null;
  let asked: { by: string; at: number; notice: FreshNotice | null } | null = null;

  const cutOff = (by: string) => {
    synced = null;
    removed = deps.person() ? { wiped: false, by } : { wiped: true, by };
    if (removed.wiped) deps.wipe();
  };

  const held = (): ListSet => ({ links: deps.links(), branches: deps.branches?.() ?? [] });

  const save = (set: ListSet) => deps.saveLinks(set.links, set.branches);

  const hear = ({ kept, theirs, branches }: Heard, device: Identity): ListSet | null => {
    const was = held();
    const lists = [kept, ...branches, was.links, ...was.branches];
    if (standingIn(lists, device.pk) === "removed") {
      const signed = lists.flat().find((l) => l.op === "revoke" && l.device === device.pk)?.pk ?? "";
      cutOff(labelIn({ links: kept, branches: lists }, theirs.person, signed));
      return null;
    }
    const follows = kept.length >= was.links.length && theirs.devices.some((d) => d.device === device.pk) && !continuesList(was.links, kept);
    const own = !was.links.length ? { links: kept, branches: [] } : follows ? adoptList(was, kept, device.pk) : joinList(was, kept, device.pk);
    const set = branches.reduce((next, b) => joinList(next, b, device.pk), own);
    if (was.links.length && set !== was) save(set);
    return set;
  };

  const ownBranches = async (branches: readonly unknown[]): Promise<DeviceLink[][]> => {
    const as = JSON.stringify([deps.who()?.pk, branches]);
    if (as === relayed.as) return relayed.branches;
    const mine: DeviceLink[][] = [];
    for (const b of branches.slice(0, DEVICE_BRANCHES_MAX)) {
      const read = Array.isArray(b) ? await readDeviceList(b) : null;
      if (read?.ok && read.list.person === deps.who()?.pk) mine.push(b as DeviceLink[]);
    }
    relayed = { as, branches: mine };
    return mine;
  };

  const sendBeside = async (client: AccountClient, set: ListSet, theirs: readonly DeviceLink[][]): Promise<void> => {
    for (const b of set.branches) {
      const head = b.at(-1)!.sig;
      if (theirs.some((l) => continuesList(l, b)) || now() - (sentAt.get(head) ?? -Infinity) < SEND_BESIDE_EVERY_MS) continue;
      sentAt.set(head, now());
      try {
        await client.publish(b);
      } catch {
        // The relay is away or doesn't take this list: the channels still carry it, and a later round sends it again.
      }
    }
  };

  const followRelay = async (client: AccountClient, set: ListSet, device: Identity): Promise<ListSet> => {
    const { links, branches } = await client.kept();
    const theirs = await readList(links);
    if (theirs.person !== deps.who()?.pk || !theirs.devices.some((d) => d.device === device.pk)) throw new Error("this app isn't in your device list any more");
    const next = (await ownBranches(branches)).reduce(
      (s, b) => joinList(s, b, device.pk),
      [held().links, ...held().branches].reduce((s, b) => joinList(s, b, device.pk), adoptList(set, links as DeviceLink[], device.pk)),
    );
    if (!removed) save(next);
    return next;
  };

  const reachable = async (): Promise<boolean> => (await deps.reachable?.()) ?? true;

  let syncing: Promise<Session | null> | null = null;

  const sync = async (): Promise<Session | null> => {
    if (removed) return null;
    const token = await deps.token();
    if (removed) return null;
    if (!token) {
      if (synced && !(await reachable())) throw new Error("the relay is away");
      synced = null;
      return null;
    }
    if (synced?.relay === deps.relayUrl() && synced.token === token) return synced;
    syncing ??= firstSync().finally(() => {
      syncing = null;
    });
    return syncing;
  };

  const firstSync = async (): Promise<Session | null> => {
    const relay = deps.relayUrl();
    const who = deps.who();
    const token = await deps.token();
    if (!who || !token) return null;
    const device = await myDevice(deps, who.name);
    const current = async () => {
      const held = await deps.token();
      if (!held) throw new Error("this app is signed out");
      if (held !== token || deps.relayUrl() !== relay || deps.who()?.pk !== who.pk) throw new Error("this app's sign-in changed meanwhile: try again");
      return held;
    };
    const client = accountClient(relay, current, device, through(deps.fetchImpl ?? timedFetch));
    const got = await client.kept();
    const kept = got.links as DeviceLink[];
    const theirs = kept.length ? await readDeviceList(kept) : null;
    const heard = theirs?.ok && theirs.list.person === who.pk ? hear({ kept, theirs: theirs.list, branches: await ownBranches(got.branches) }, device) : undefined;
    if (heard === null) return null;
    const started = deps.started?.();
    let ours = deps.links();
    if (!ours.length && started && (await readList([started.link])).person === who.pk) ours = [started.link];
    if (!ours.length) {
      const person = deps.person();
      if (!person) throw new Error("this app lost its device list: forget it from another of your devices and sign in again");
      ours = [await rootLink(person, { pk: device.pk, xpk: device.xpk!, label: deps.label(), os: deps.os(), as: "desktop" }, now())];
    }
    let set: ListSet = { ...held(), links: ours };
    if (!kept.length) {
      if ((await client.publish(ours)) === "branch") set = await followRelay(client, set, device);
    } else {
      if (!heard) {
        await readList(kept);
        throw new AnotherPerson({ client, device, current });
      }
      set = heard;
      if (heard.links.length > kept.length) {
        if ((await client.publish(heard.links)) === "branch") set = await followRelay(client, heard, device);
      } else if (!continuesList(kept, heard.links)) throw new Error("this app isn't in your device list any more");
    }
    if (!(await readList(set.links)).devices.some((d) => d.device === device.pk)) throw new Error("this app isn't in your device list any more");
    save(set);
    synced = { relay, token, client, device, current };
    return synced;
  };

  const refresh = async (s: Session): Promise<boolean> => {
    const got = await s.client.kept();
    const kept = got.links as DeviceLink[];
    if (!kept.length) return true;
    const theirs = await readList(kept);
    if (theirs.person !== deps.who()?.pk) throw new AnotherPerson(s);
    const branches = await ownBranches(got.branches);
    const set = hear({ kept, theirs, branches }, s.device);
    if (set) await sendBeside(s.client, set, [kept, ...branches]);
    return !!set;
  };

  const renewDue = async (s: Session) => {
    if (now() - renewedAt < RENEW_EVERY_MS) return;
    renewedAt = now();
    const set = held();
    const list = await honoured(set);
    if (!list.devices.some((d) => d.device === s.device.pk && d.approve)) return;
    const removed = new Set(list.revoked);
    for (const d of dueForRenewal(await readList(set.links), now())) if (!removed.has(d.device)) await extend(s.client, s.device, { op: "renew", device: d.device, until: certUntil(now()) });
  };

  const shareBook = async (s: { device: Identity }): Promise<UnsentList | null> => {
    const list = await honoured(held());
    if (!approvingDevice(list, s.device.pk, now())) return "expired";
    const client = bookClient(deps.relayUrl(), s.device, list.person, through(deps.fetchImpl ?? timedFetch));
    if (!shared) {
      const slots = await client.slots().catch((err: unknown) => {
        // A new computer the relay's device list doesn't name yet has no book to read back: the one sent now brings the newer list. A renewed one may have, so it waits.
        if (err instanceof BookRefused && err.status === 403 && !deps.links().some((l) => l.op === "renew" && l.device === s.device.pk)) return [];
        throw err;
      });
      if (!slots) return "relay";
      const mine = slots.find((x) => x.device === s.device.pk);
      const opened = mine ? await openBook(s.device, mine, list, now()) : null;
      shared = { entries: opened?.channels ?? [], key: "", at: mine?.at ?? 0 };
    }
    const entries = nextEntries(shared.entries, deps.channels(), now(), new Set(deps.forgotten?.() ?? []));
    const readers = bookReaders(list, now());
    const key = canonical({ entries, readers, version: list.version });
    if (key === shared.key) return null;
    const at = Math.max(now(), shared.at + 1);
    if (!(await deps.token())) return (await reachable()) ? "signed-out" : "relay";
    try {
      if (!(await client.put(deps.links(), at, await sealBook(s.device, list.person, readers, entries, at)))) return "relay";
    } catch (err) {
      shared = null;
      throw err;
    }
    shared = { entries, key, at };
    return null;
  };

  const sendBook = (s: { device: Identity }): Promise<void> => {
    sending = sending.then(async () => {
      try {
        unsent = await shareBook(s);
      } catch {
        // The relay is away or kept a newer book from this app: the next round reads it back and writes again.
        unsent = "relay";
      }
    });
    return sending;
  };

  let turn: Promise<unknown> = Promise.resolve();

  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const next = turn.then(work);
    turn = next.catch(() => {});
    return next;
  };

  const isOurs = async (s: Session): Promise<boolean> => (await readList(await s.client.links())).person === deps.who()?.pk;

  const accountOf = async (s: Session): Promise<string> => {
    const user = await s.client.user();
    await s.current();
    return `${deps.relayUrl()} ${user}`;
  };

  const settleStarted = async (s: Session, notice: FreshNotice | null): Promise<void> => {
    const started = deps.started?.();
    if (!started || started.over || started.account !== account) return;
    if (!blocked) {
      if (!notice) deps.saveStarted?.(null);
      return;
    }
    const over = () => deps.saveStarted?.({ ...started, over: true });
    if (!notice) {
      const mayStillArrive = !started.id && now() - started.link.at <= 2 * AUTH_SKEW_MS;
      if (mayStillArrive || (await isOurs(s))) return;
      await s.current();
      return over();
    }
    if (started.id) return notice.id === started.id ? undefined : over();
    const sent = await s.client.startFresh(started.link).catch((err: unknown) => (err instanceof AccountError ? err : Promise.reject(err)));
    await s.current();
    if (!(sent instanceof AccountError)) deps.saveStarted?.({ ...started, id: sent.id });
    else if (sent.status === 409) over();
  };

  const lookAtStartOver = async (s: Session): Promise<FreshNotice | null> => {
    const by = `${blocked} ${account}`;
    const ended = !!asked?.notice && asked.notice.ends <= now();
    if (asked?.by === by && !ended && now() - asked.at < START_OVER_EVERY_MS) return asked.notice;
    if (asked?.by !== by) asked = null;
    const notice = await s.client.fresh();
    await s.current();
    await settleStarted(s, notice);
    await s.current();
    asked = { by, at: now(), notice };
    return notice;
  };

  const readStartOver = async (s: Session, another: boolean): Promise<void> => {
    try {
      const mine = await accountOf(s);
      blocked = another;
      account = mine;
      await lookAtStartOver(s);
    } catch {
      // The relay is away or the sign-in changed: what this app knew about a start-over stays, and the next poll asks again.
    }
  };

  const noteStartOver = (s: Session, another: boolean): Promise<void> => inTurn(() => readStartOver(s, another));

  const startOverView = (list: DeviceList | null): StartOverView | null => {
    const notice = asked?.notice ?? null;
    const started = deps.started?.() ?? null;
    const person = !!deps.person();
    if (notice) {
      const { id, label, os, at, ends } = notice;
      const about = { id, label: inlineText(label, 60), os: inlineText(os, 60), at, ends };
      if (blocked) return { kind: "waiting", ...about, mine: started?.id === id };
      return { kind: "asked", ...about, can: person || (!!list && !!currentDevice(list, deps.device()?.pk ?? "", now())) };
    }
    if (!blocked) return null;
    if (started && !started.over && started.account !== account) return { kind: "elsewhere", login: started.login };
    return { kind: "blocked", can: person && !list, cancelled: started?.account === account && !!started?.id && started.over };
  };

  const asPressed = <T>(work: (pressed: (s: Session) => Promise<string>) => Promise<T>): Promise<T> => {
    const seen = account;
    const person = deps.who()?.pk;
    return inTurn(() =>
      work(async (s) => {
        const mine = await accountOf(s);
        if (mine !== seen || deps.who()?.pk !== person) throw new Error("Your sign-in changed meanwhile: look again and try once more.");
        return mine;
      }),
    );
  };

  const blockedAt = (): Promise<Session | null> =>
    sync().then(
      () => null,
      (err: unknown) => {
        if (err instanceof AnotherPerson) return err.at;
        throw err;
      },
    );

  const beginStartOver = async (pressed: (s: Session) => Promise<string>): Promise<void> => {
    const at = await blockedAt();
    const mine = at && (await pressed(at));
    const person = deps.person();
    if (!at || !mine || !person || deps.links().length) throw new Error("this computer has nothing to start over");
    blocked = true;
    asked = null;
    account = mine;
    const waiting = await lookAtStartOver(at);
    if (waiting) {
      if (deps.started?.()?.id === waiting.id) return;
      throw new Error("a start-over from another computer is already waiting for this sign-in");
    }
    const before = deps.started?.();
    const again = before && !before.over && before.account === mine ? before : null;
    if (before && !before.over && !again) throw new Error(`you already asked to start over with ${before.login}: sign in with that GitHub account to see where it stands`);
    const { device } = at;
    const link = again?.link ?? (await rootLink(person, { pk: device.pk, xpk: device.xpk!, label: deps.label(), os: deps.os(), as: "desktop" }, now()));
    await at.current();
    const started = { account: mine, login: deps.login?.() ?? "", link, id: null, over: false };
    deps.saveStarted?.(started);
    try {
      const notice = await at.client.startFresh(link);
      await at.current().catch(async (err: unknown) => {
        const renewed = await blockedAt();
        if (!renewed) throw err;
        await pressed(renewed);
      });
      deps.saveStarted?.({ ...started, id: notice.id });
      asked = { by: `${blocked} ${account}`, at: now(), notice };
    } catch (err) {
      asked = null;
      await readStartOver(at, true);
      if (!deps.started?.()?.id) throw err;
    }
  };

  const endStartOver = async (id: string, pressed: (s: Session) => Promise<string>): Promise<void> => {
    let another = false;
    const s = await sync().catch((err: unknown) => {
      if (!(err instanceof AnotherPerson)) throw err;
      another = true;
      return err.at;
    });
    if (!s) throw new Error("sign in to cancel the start-over");
    await pressed(s);
    const person = another ? null : deps.person();
    const client = person ? accountClient(deps.relayUrl(), s.current, person, through(deps.fetchImpl ?? timedFetch)) : s.client;
    asked = null;
    await client.cancelFresh(id).finally(() => readStartOver(s, another));
    if (deps.started?.()?.id === id) deps.saveStarted?.(null);
  };

  const session = async (): Promise<Session | null> => {
    try {
      const s = await sync();
      if (s && (await refresh(s))) {
        await noteStartOver(s, false);
        return s;
      }
      blocked = false;
      asked = null;
      unsent = removed || !deps.who() ? null : (await reachable()) ? "signed-out" : "relay";
      return null;
    } catch (err) {
      unsent = "relay";
      if (err instanceof AnotherPerson) await noteStartOver(err.at, true);
      throw err;
    }
  };

  const live = async (id: string): Promise<{ client: AccountClient; device: Identity; e: Enrollment }> => {
    const s = await sync();
    if (!s) throw new Error("sign in to approve a device");
    const e = await s.client.enrollment();
    if (!e || e.id !== id) throw new Error("that device stopped asking");
    return { ...s, e };
  };

  const end = async (client: AccountClient, id: string): Promise<void> => {
    requests.delete(id);
    ended.add(id);
    await client.drop(id).catch(() => {});
  };

  const request = async (id: string) => {
    const s = await live(id);
    const kept = requests.get(id);
    if (!kept) throw new Error("that device stopped asking");
    if (!sameAsk(kept.ask, s.e.ask)) {
      await end(s.client, id);
      throw new Error("this device's request changed: start again on the new device");
    }
    return { ...s, kept };
  };

  const extend = async (client: AccountClient, device: Identity, body: DeviceLinkBody): Promise<{ links: DeviceLink[]; list: DeviceList }> => {
    const got = await client.kept();
    const kept = got.links as DeviceLink[];
    const theirs = kept.length ? await readList(kept) : null;
    if (theirs && theirs.person !== deps.who()?.pk) throw new Error("this app's person doesn't match your device list");
    const set = theirs ? hear({ kept, theirs, branches: await ownBranches(got.branches) }, device) : held();
    if (!set) throw new Error("this app was removed from your devices");
    const list = await honoured(set);
    if (!list.devices.some((d) => d.device === device.pk && d.approve)) throw new Error("this app can't change your devices any more");
    if (body.op === "add" && (await readList(set.links)).devices.some((d) => d.device === body.device && d.dxpk === body.dxpk)) return { links: set.links, list };
    const links = [...set.links, await nextLink(list, device, body, now())];
    const put = await client.publish(links).catch((err: unknown) => {
      if (body.op !== "revoke" || !(err instanceof AccountError) || err.status !== 409) throw err;
      const since = held();
      if (!removed) save({ ...since, branches: addBranch(since.links, since.branches, links, device.pk) ?? since.branches });
      throw new Beside(err.message);
    });
    if (put === "branch") {
      await followRelay(client, { ...set, links }, device);
      throw new Beside("your device list changed meanwhile: try again");
    }
    const since = held();
    if (!removed) save([since.links, ...since.branches].reduce((next, l) => joinList(next, l, device.pk), adoptList(set, links, device.pk)));
    return { links, list };
  };

  const signedIn = async () => {
    const s = await sync();
    if (!s) throw new Error("sign in to change your devices");
    return s;
  };

  return {
    async poll() {
      const s = await session();
      if (!s) return null;
      try {
        await renewDue(s);
      } catch {
        // Another app renewed first, or the relay is away: the list stays as it was, and the next round tries again.
      }
      await sendBook(s);
      const e = await s.client.enrollment();
      if (!e) {
        requests.clear();
        return null;
      }
      if (ended.has(e.id)) return null;
      const kept = requests.get(e.id) ?? { ask: e.ask, ours: null };
      if (!sameAsk(kept.ask, e.ask)) {
        await end(s.client, e.id);
        return null;
      }
      requests.set(e.id, kept);
      const mine = e.answer?.device === s.device.pk && kept.ours !== null;
      const stage = !e.answer ? "new" : !mine ? "elsewhere" : e.reveal ? "digits" : "waiting";
      const who = deps.who();
      const fingerprint = who ? await personFingerprint(who.pk) : null;
      return { id: e.id, label: kept.ask.label, os: kept.ask.os, as: kept.ask.as, at: e.at, stage, fingerprint };
    },

    async share() {
      try {
        const s = await session();
        if (s) await sendBook(s);
      } catch {
        // The relay is away: session kept the reason for the app to show, and the next poll sends the list again.
      }
    },

    async answer(id) {
      const { client, device, e, kept } = await request(id);
      const ours = kept.ours ?? { nonce: enrollNonce(), tries: 0 };
      if (e.answer?.device === device.pk && e.answer.nonce === ours.nonce) return;
      if (e.answer) throw new Error("another app already answered this device");
      kept.ours = ours;
      await client.answer(id, { device: device.pk, dxpk: device.xpk!, nonce: ours.nonce });
    },

    async confirm(id, digits) {
      const { client, device, e, kept } = await request(id);
      const { ask, ours } = kept;
      if (!ours || !e.answer || e.answer.device !== device.pk) throw new Error("this app didn't answer that device: turn it away and ask again");
      if (!e.reveal) throw new Error("the device hasn't shown its digits yet");
      const answer = { device: device.pk, dxpk: device.xpk!, nonce: ours.nonce };
      const honest = e.answer.nonce === ours.nonce && (await revealMatches(ask, e.reveal.nonce));
      const expected = honest ? await enrollDigits(ask, answer, e.reveal.nonce) : null;
      if (expected === null || digits.replace(/\D/g, "") !== expected) {
        ours.tries++;
        const left = TRIES - ours.tries;
        if (left <= 0) await end(client, id);
        return { ok: false, left: Math.max(0, left) };
      }
      const { links, list } = await extend(client, device, {
        op: "add",
        device: ask.device,
        dxpk: ask.dxpk,
        label: ask.label,
        os: ask.os,
        as: ask.as,
        approve: ask.as === "desktop",
        until: certUntil(now()),
      });
      const who = deps.who();
      if (!who || who.pk !== list.person) throw new Error("this app's person doesn't match your device list");
      const person = ask.as === "computer" ? deps.person() : null;
      const cert = person ? await certifyMachine(person, { pk: ask.device, xpk: ask.dxpk, label: ask.label }, now()) : null;
      const grant: EnrollGrant = {
        kind: "kiwi-enroll-grant",
        v: 1,
        links,
        person: { pk: who.pk, name: who.name, xpk: who.xpk },
        relay: deps.relayUrl(),
        channels: deps.channels(),
        ...(cert ? { cert } : {}),
      };
      const mailbox = await enrollMailbox(deps.relayUrl(), device, { ...e, ask, answer: { ...answer, at: e.answer.at } }, through(deps.fetchImpl ?? timedFetch));
      await putGrant(mailbox, grant, ask.device);
      if (ask.as === "computer") deps.computer?.({ label: ask.label, os: ask.os, machinePk: ask.device, machineXpk: ask.dxpk, personPk: who.pk, at: now() });
      await end(client, id);
      return { ok: true, label: ask.label };
    },

    async deny(id) {
      const s = await sync();
      if (!s) return;
      requests.delete(id);
      await s.client.drop(id);
    },

    async list() {
      const s = await sync();
      if (!s || !(await refresh(s))) return null;
      const links = deps.links();
      const list = await readList(links);
      const hosts = runnerHosts(list, links);
      return list.devices.map((d) => {
        const app = hosts.get(d.device);
        return { id: d.device, label: d.label, os: d.os, as: d.as, approve: d.approve, until: d.until, thisOne: d.device === s.device.pk, ...(app ? { app } : {}) };
      });
    },

    async forget(target) {
      const { client, device } = await signedIn();
      if (target === device.pk) throw new Error("forget this app from another of your devices");
      const revoke = () => extend(client, device, { op: "revoke", device: target });
      const gone = async (err: unknown) => {
        if (removed || !(await readList(deps.links())).revoked.includes(target)) throw err;
      };
      await revoke().catch(async (err: unknown) => {
        if (err instanceof Beside) await revoke().catch(gone);
        else await gone(err);
      });
    },

    async renew(target) {
      const { client, device } = await signedIn();
      await extend(client, device, { op: "renew", device: target, until: certUntil(now()) });
    },

    async addComputer(m) {
      const s = await sync();
      if (!s || !(await refresh(s))) return null;
      const list = await honoured(held());
      if (!approvingDevice(list, s.device.pk, now())) return null;
      if (list.revoked.includes(m.pk)) throw new Error("this computer was removed from your devices: it needs a new kiwi key before it can be added again");
      if (listedComputer(list, m.pk, now())) return deps.links();
      const listed = (await readList(deps.links())).devices.find((d) => d.device === m.pk);
      if (listed && !list.devices.some((d) => d.device === m.pk)) throw new Error("this computer is on hold: forget it, then add it again with a new kiwi key");
      if (listed && listed.as !== "computer") throw new Error("this computer's key is listed as another kind of device");
      if (listed) {
        const { links } = await extend(s.client, s.device, { op: "renew", device: m.pk, until: certUntil(now()) });
        return links;
      }
      const { links } = await extend(s.client, s.device, { op: "add", device: m.pk, dxpk: m.xpk, label: m.label, os: m.os, as: "computer", approve: false, until: certUntil(now()) });
      return links;
    },

    startOver: () => asPressed(beginStartOver),

    cancelStartOver: (id) => asPressed((pressed) => endStartOver(id, pressed)),

    async news() {
      if (removed) return { links: [], revokes: [], removed };
      const set = held();
      const { links, branches } = set;
      const list = links.length ? await honoured(set) : null;
      const start = startOverView(list);
      if (!list) return start && { links: [], revokes: [], removed: null, start };
      const revokes = list.revokes.map((r) => ({ device: r.device, label: r.label, as: r.as, by: labelIn(set, list.person, r.by), at: r.at, older: r.older }));
      const phones = list.devices.some((d) => d.as === "phone" && d.until > now());
      return { links, ...(branches.length ? { branches } : {}), revokes, removed: null, ...(unsent && phones ? { unsent } : {}), ...(start ? { start } : {}) };
    },
  };
}

export interface EnrolleeDeps {
  relayUrl: () => string;
  signIns?: SignIns;
  token: () => Promise<string | null>;
  who: () => PublicPerson | null;
  enrolled: (grant: EnrollGrant, device: Identity) => void;
  label: () => string;
  os: () => string;
  as?: "desktop" | "phone";
  fetchImpl?: typeof fetch;
}

export interface Enrollee {
  begin(): Promise<void>;
  status(): Promise<EnrollStatusView | null>;
  keep(): Promise<EnrollKeptView>;
  cancel(): Promise<void>;
}

interface Asking {
  id: string;
  turn: SignInTurn;
  ask: EnrollAsk;
  nonce: string;
  relay: string;
  client: AccountClient;
  device: Identity;
  seen: Enrollment | null;
  check: { grant: EnrollGrant; mailbox: Mailbox; person: EnrollPersonView } | null;
}

async function putGrant(mailbox: Mailbox, grant: EnrollGrant, device: string): Promise<void> {
  try {
    await mailbox.put("b", grant);
  } catch (err) {
    if (!(err instanceof MailboxError) || err.status !== 409) throw err;
    const there = await mailbox.get("b");
    if (there !== null && (await readEnrollGrant(there, device))?.person.pk !== grant.person.pk) throw err;
  }
}

const someone = (name: string): string => inlineText(name, 60) || "someone";

export function createEnrollee(deps: EnrolleeDeps): Enrollee {
  let asking: Asking | null = null;
  let asks = 0;
  const turns = deps.signIns ?? signIns();
  const current = (a: Asking) => asking === a && !a.turn.over();

  const letGo = async () => {
    const a = asking;
    asking = null;
    if (!a) return;
    await a.client.drop(a.id).catch(() => {});
    await a.check?.mailbox.drop().catch(() => {});
  };

  return {
    async begin() {
      if (deps.who()) throw new Error("this app already holds your person");
      const turn = turns.now();
      const mine = ++asks;
      const over = () => mine !== asks || turn.over();
      const token = await deps.token();
      if (!token) throw new Error("sign in first, with the account your other computer uses");
      if (over()) throw new Error(SIGN_IN_CHANGED);
      await letGo();
      if (over()) throw new Error(SIGN_IN_CHANGED);
      const relay = deps.relayUrl();
      const device = await withExchangeKey(await generateIdentity(deps.label()));
      const send = deps.fetchImpl ?? timedFetch;
      const whileMine = Object.assign(
        async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
          if (init?.method === "POST" && over()) throw new Error(SIGN_IN_CHANGED);
          return send(input, init);
        },
        { preconnect: send.preconnect },
      );
      const client = accountClient(relay, async () => (over() ? token : ((await deps.token()) ?? token)), device, whileMine);
      const { ask, nonce } = await askToEnroll(device, { label: deps.label(), os: deps.os(), as: deps.as ?? "desktop" });
      const id = await client.ask(ask);
      if (over()) {
        await client.drop(id).catch(() => {});
        throw new Error(SIGN_IN_CHANGED);
      }
      asking = { id, turn, ask, nonce, relay, client, device, seen: null, check: null };
    },

    async status() {
      const a = asking;
      if (!a) return null;
      if (!current(a)) {
        await letGo();
        return null;
      }
      if (a.check) return { stage: "check", person: a.check.person };
      if (!a.seen) {
        const e = await a.client.enrollment();
        if (!current(a)) return null;
        if (!e || e.id !== a.id) {
          asking = null;
          return { stage: "gone" };
        }
        if (!e.answer) return { stage: "asking" };
        if (!e.reveal) await a.client.reveal(a.id, a.nonce);
        a.seen = { ...e, ask: a.ask, reveal: { nonce: a.nonce, at: e.reveal?.at ?? Date.now() } };
      }
      const e = a.seen;
      const mailbox = await enrollMailbox(a.relay, a.device, e, deps.fetchImpl ?? timedFetch);
      let raw = await mailbox.get("b");
      if (!current(a)) return null;
      if (raw === null) {
        const still = await a.client.enrollment();
        if (still?.id === a.id) return { stage: "digits", digits: await enrollDigits(e.ask, e.answer!, a.nonce) };
        raw = await mailbox.get("b");
        if (!current(a)) return null;
        if (raw === null) {
          asking = null;
          return { stage: "gone" };
        }
      }
      const grant = await readEnrollGrant(raw, a.device.pk);
      if (!grant) throw new Error("the grant your other computer sent doesn't hold up");
      const person = { name: someone(grant.person.name), fingerprint: await personFingerprint(grant.person.pk) };
      if (!current(a)) return null;
      a.check = { grant, mailbox, person };
      return { stage: "check", person };
    },

    async keep() {
      const a = asking;
      if (!a?.check || !current(a)) throw new Error("check your person's key before this app keeps it");
      asking = null;
      const { grant, mailbox } = a.check;
      const held = deps.who();
      if (held) {
        await mailbox.drop().catch(() => {});
        throw new Error(`kept nothing: while this waited, this app became one of ${someone(held.name)}'s devices (key ${await personFingerprint(held.pk)})`);
      }
      deps.enrolled(grant, a.device);
      await mailbox.drop().catch(() => {});
      return { stage: "done", person: grant.person, channels: grant.channels };
    },

    cancel() {
      asks++;
      return letGo();
    },
  };
}
