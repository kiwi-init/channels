import { readerOf } from "./reader.ts";
import { forgetUnopened, lateIn, notePassed } from "./unopened.ts";
import { afterEach, describe, expect, test } from "bun:test";

import type { Member } from "@kiwi/core/membership.ts";
import { FOLD_RULES, PROTOCOL_VERSION, SNAPSHOT_EVERY, SNAPSHOT_TOO_LARGE, type Message } from "@kiwi/core/protocol.ts";
import { fold, type FoldBase } from "@kiwi/core/state.ts";
import { ChannelGone } from "@kiwi/core/client/relay-errors.ts";
import type { ChannelOps, FollowEvent } from "../../../desktop/src/bridge.ts";
import { ChannelLink } from "./channel-ops.ts";
import { APP_BEACON_MS, ChannelStore, foldOnLoaded, PAGE, PRESENCE_MISSING_MS, PRESENCE_SETTLE_MS, REACH, WINDOW } from "./channel-store.ts";
import { PRESENCE_TTL } from "./online.ts";
import { toKept } from "./kept.ts";
import { REFOLLOW_MS } from "./refollow.ts";
import type { StoredMember } from "./store.ts";
import { dropWarm, foldedFor, keepWarm, LEAN, leanLoadsThrough, leanNow, LIGHT, warmOf, type Warm } from "./warm.ts";
import { useHistoryDb, type CachedRow, type HistoryDb } from "./history.ts";

const CODE = "mc2-store-test";
const ME = "pk-me";
const member: StoredMember = { code: CODE, identity: { name: "me", pk: ME }, access: { roomId: "room-1", ownerPk: "pk-owner" } as StoredMember["access"], at: 0 };
const msg = (seq: number): Message => ({ v: PROTOCOL_VERSION, id: `id-${seq}`, from: "atlas", kind: "msg", body: `m${seq}`, ts: 1_700_000_000_000 + seq, seq, sigOk: true });
const person = (name: string, pk: string): Member => ({ name, pk, xpk: `x${pk}`, owner: false, at: 0, active: true });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(ok: () => boolean, progress?: () => object): Promise<void> {
  const from = performance.now();
  for (let i = 0; i < 200 && !ok(); i++) await sleep(1);
  if (!ok() && progress) console.error("until gave up", { afterMs: Math.round(performance.now() - from), ...progress() });
  expect(ok()).toBe(true);
}

type Answer = (...args: unknown[]) => unknown;

function relay(
  head = 0,
  opts: {
    owner?: boolean;
    answers?: Record<string, Answer>;
    older?: (before: number, limit: number) => { rows: CachedRow[]; done: boolean };
    open?: (rows: CachedRow[]) => (Message | { seq: number; unread: true; failed?: true } | null)[];
    index?: (rows: CachedRow[], from: number) => number | null;
    kept?: object;
  } = {},
) {
  let roster: Member[] = [person("atlas", "pk-atlas")];
  const follows: { since: number; on: (e: FollowEvent) => void; stopped: boolean }[] = [];
  const lent = { emitted: [] as string[], released: 0 };
  const calls: { op: string; args: unknown[] }[] = [];
  const kept: { at: number; state: object }[] = [];
  const beacons: { client: string; query?: boolean }[] = [];
  const answers: Record<string, Answer> = {
    head: () => head,
    members: () => roster,
    requests: () => [],
    rotateIfDue: () => false,
    snapshot: () => null,
    snapshotIfDue: () => null,
    snapshotAt: () => null,
    title: () => null,
    guard: () => null,
    rooms: () => null,
    reconcilePosting: () => [],
    sayWhoLeft: () => 0,
    send: () => head + 1,
    drainGithub: () => undefined,
    syncGithubRules: () => undefined,
    syncGithubReleases: () => undefined,
    syncGithub: () => 0,
    githubStatus: () => ({ app: true, repos: [] }),
    ...opts.answers,
  };
  const ops = {
    call: async (_code: string, op: string, ...args: unknown[]) => {
      calls.push({ op, args });
      return (await answers[op]?.(...args)) ?? null;
    },
    presence: (_code: string, p: { client: string; query?: boolean }) => {
      beacons.push(p);
      return Promise.resolve();
    },
    openRows: (_code: string, rows: CachedRow[]) => {
      calls.push({ op: "openRows", args: [rows.length] });
      return Promise.resolve(opts.open?.(rows) ?? []);
    },
    reopenRows: (_code: string, rows: CachedRow[]) => {
      calls.push({ op: "openRows", args: [rows.length] });
      return Promise.resolve({ opened: opts.open?.(rows) ?? [], rows: [] });
    },
    olderRows: (_code: string, before: number, limit: number) => {
      calls.push({ op: "olderRows", args: [before, limit] });
      return Promise.resolve(opts.older?.(before, limit) ?? { rows: [], done: true });
    },
    indexRows: (_code: string, rows: CachedRow[], _inputs: unknown, from: number) => {
      calls.push({ op: "indexRows", args: [rows.length, from] });
      return Promise.resolve(opts.index?.(rows, from) ?? null);
    },
    keep: (_code: string, state: object) => {
      kept.push({ at: Date.now(), state });
      return Promise.resolve(null);
    },
    openKept: () => Promise.resolve(opts.kept ?? null),
    nudge: () => {},
    follow: (_code: string, since: number, on: (e: FollowEvent) => void) => {
      const f = { since, on, stopped: false };
      follows.push(f);
      return () => {
        f.stopped = true;
      };
    },
  } as unknown as ChannelOps;
  const link = new ChannelLink(CODE, "room-1", ME, opts.owner ? ME : "pk-owner", ops);
  const lend = () => ({ emit: (e: { _tag: string }) => void lent.emitted.push(e._tag), release: () => void lent.released++ });
  const live = () => follows.at(-1)!;
  const say = (e: FollowEvent) => live().on(e);
  let rosterAt = 0;
  const setRoster = (next: Member[]) => {
    rosterAt = Date.now();
    roster = next;
  };
  const changedAt = () => rosterAt;
  const called = (op: string) => calls.filter((c) => c.op === op);
  return { link, lend, follows, lent, live, say, setRoster, changedAt, called, kept, beacons };
}

const doc = (...texts: string[]) => ({ "room:general": texts.map((text, i) => ({ id: `b${i + 1}`, author: "atlas", at: i + 1, text })) });
const said = (lines: ReturnType<typeof doc>) => lines["room:general"];

const leftOpen = new Set<() => void>();

const opening = (store: ChannelStore): (() => void) => {
  const stop = store.open();
  const close = () => {
    leftOpen.delete(close);
    stop();
  };
  leftOpen.add(close);
  return close;
};

const opened = async (r: ReturnType<typeof relay>, human?: null) => {
  const store = new ChannelStore(member, human, { link: r.link, lend: r.lend });
  const close = opening(store);
  if (human !== null) await until(() => r.follows.length > 0);
  return { store, close };
};

afterEach(() => {
  for (const close of [...leftOpen]) close();
  dropWarm(CODE);
});

describe("a store a test leaves open (#2261)", () => {
  let left: ReturnType<typeof relay> | undefined;

  test("is still following when its test ends without closing it", async () => {
    left = relay(0);
    await opened(left);
    expect(left.live().stopped).toBe(false);
  });

  test("is closed before the next test runs, so it can't write over that test's warm copy", () => {
    expect(left?.live().stopped).toBe(true);
  });
});

describe("a channel store", () => {
  test("follows from the relay's head once open, and goes live on the relay's Open", async () => {
    const r = relay(0);
    const { store, close } = await opened(r);
    expect(r.live().since).toBe(0);
    expect(store.handle.value.connection).toBe("connecting");
    expect(store.handle.value.ready).toBe(true);
    r.say({ _tag: "Open" });
    expect(store.handle.value.connection).toBe("live");
    r.say({ _tag: "Down" });
    expect(store.handle.value.connection).toBe("reconnecting");
    close();
  });

  test("a roster that can't be read leaves the channel open but not known, and is asked for less and less often until it comes in", async () => {
    let failing = true;
    const at: number[] = [];
    const answers = {
      members: () => {
        at.push(performance.now());
        return failing ? Promise.reject(new Error("the wifi dropped")) : [person("atlas", "pk-atlas")];
      },
    };
    const r = relay(0, { answers });
    const { store, close } = await opened(r);
    r.say({ _tag: "Open", kind: "page" });
    await until(() => at.length === 2);
    await sleep(1_700);
    expect(store.handle.value).toMatchObject({ ready: true, connection: "live", caughtUp: true, rosterIn: false, roster: [] });
    expect(at).toHaveLength(4);
    expect(at[3]! - at[2]!).toBeGreaterThan(1.5 * (at[2]! - at[1]!));
    failing = false;
    r.say({ _tag: "Roster" });
    await until(() => store.handle.value.rosterIn);
    expect(store.handle.value.roster.map((m) => m.name)).toEqual(["atlas"]);
    await sleep(2_200);
    expect(at).toHaveLength(5);
    close();
  }, 10_000);

  test("a slow roster answer never puts an older roster back over a newer one", async () => {
    const before = [person("atlas", "pk-atlas")];
    const after = [...before, person("calm-heron", "pk-heron")];
    const asked: ((roster: Member[]) => void)[] = [];
    let held = false;
    const r = relay(0, { answers: { members: () => (held ? new Promise<Member[]>((answer) => asked.push(answer)) : before) } });
    const { store, close } = await opened(r);
    held = true;
    const first = store.handle.value.refreshRoster();
    const second = store.handle.value.refreshRoster();
    await sleep(5);
    asked[1]?.(after);
    await sleep(5);
    asked[0]!(before);
    await first;
    await until(() => asked.length === 2);
    asked[1]!(after);
    await second;
    expect(store.handle.value.roster.map((m) => m.name)).toEqual(["atlas", "calm-heron"]);
    const more = [1, 2, 3].map(() => store.handle.value.refreshRoster());
    await sleep(5);
    expect(asked).toHaveLength(3);
    asked[2]!(after);
    await until(() => asked.length === 4);
    asked[3]!(after);
    await Promise.all(more);
    expect(asked).toHaveLength(4);
    close();
  });

  test("a join request that was approved stays gone when an older answer comes in late", async () => {
    const waiting = [{ id: "r-1", name: "calm-heron" }];
    const asked: ((requests: object[]) => void)[] = [];
    let held = false;
    const r = relay(0, { owner: true, answers: { requests: () => (held ? new Promise<object[]>((answer) => asked.push(answer)) : waiting) } });
    const { store, close } = await opened(r);
    await until(() => store.handle.value.requests.length === 1);
    held = true;
    r.say({ _tag: "Request" });
    await until(() => asked.length === 1);
    const afterApproval = store.handle.value.refreshRequests();
    await sleep(5);
    asked[1]?.([]);
    await sleep(5);
    asked[0]!(waiting);
    await until(() => asked.length === 2);
    asked[1]!([]);
    await afterApproval;
    await sleep(5);
    expect(store.handle.value.requests).toEqual([]);
    close();
  });

  test("the channel's rules and rooms never go back to an older answer that comes in late", async () => {
    const at = (since: number) => ({ guard: { charter: { text: `v${since}`, since }, hold: null, repos: null }, rooms: { list: [{ id: `r${since}`, name: `room-${since}` }], since } });
    const guards: ((guard: object) => void)[] = [];
    const rooms: ((rooms: object) => void)[] = [];
    let held = false;
    const r = relay(0, {
      answers: {
        guard: () => (held ? new Promise<object>((answer) => guards.push(answer)) : at(1).guard),
        rooms: () => (held ? new Promise<object>((answer) => rooms.push(answer)) : at(1).rooms),
      },
    });
    const page = Object.getOwnPropertyDescriptor(globalThis, "window");
    Object.defineProperty(globalThis, "window", { value: new EventTarget(), configurable: true });
    const { store, close } = await opened(r);
    await until(() => store.handle.value.state.charter?.text === "v1");
    held = true;
    r.say({ _tag: "Info" });
    r.say({ _tag: "Info" });
    if (page) Object.defineProperty(globalThis, "window", page);
    else Reflect.deleteProperty(globalThis, "window");
    await until(() => guards.length > 0);
    await sleep(5);
    guards[1]?.(at(3).guard);
    rooms[1]?.(at(3).rooms);
    await sleep(5);
    guards[0]!(at(2).guard);
    rooms[0]!(at(2).rooms);
    await until(() => guards.length === 2);
    guards[1]!(at(3).guard);
    rooms[1]!(at(3).rooms);
    await sleep(5);
    expect(store.handle.value.state.charter?.text).toBe("v3");
    expect([...store.handle.value.state.rooms.keys()].filter((id) => /^r\d$/.test(id))).toEqual(["r3"]);
    close();
  });

  test("a setting that changes while the last one is being copied to the relay is copied too, with no more messages", async () => {
    let kept: { text: string | null; since: number } | null = null;
    const waiting: (() => void)[] = [];
    let held = false;
    const guard = () => ({ charter: kept, hold: null, repos: null });
    const r = relay(0, {
      owner: true,
      answers: {
        members: () => [{ ...person("me", ME), owner: true, kind: "human" }],
        setCharter: (charter) => void (kept = charter as typeof kept),
        guard: () => (held ? new Promise((answer) => waiting.push(() => answer(guard()))) : guard()),
        title: () => (held ? new Promise(() => {}) : null),
      },
    });
    const { store, close } = await opened(r);
    await until(() => store.handle.value.rosterIn && store.handle.value.caughtUp);
    held = true;
    const charter = (seq: number, text: string): Message => ({ ...msg(seq), from: "me", pk: ME, kind: "event", ev: { op: "charter.set", text } });
    r.say({ _tag: "Message", message: charter(1, "A"), row: null });
    await until(() => waiting.length === 1);
    r.say({ _tag: "Message", message: charter(2, "B"), row: null });
    await until(() => store.handle.value.state.charter?.text === "B");
    held = false;
    waiting[0]!();
    await until(() => r.called("setCharter").length === 2);
    expect(r.called("setCharter").map((c) => c.args[0])).toMatchObject([{ text: "A" }, { text: "B" }]);
    close();
  });

  test("a read from before the store closed changes nothing and forgets nothing, also after it opens again", async () => {
    const requests: { ok: (list: object[]) => void; no: (err: Error) => void }[] = [];
    const rosters: ((roster: Member[]) => void)[] = [];
    let held = false;
    const answers = {
      requests: () => (held ? new Promise<object[]>((ok, no) => requests.push({ ok, no })) : []),
      members: () => (held ? new Promise<Member[]>((ok) => rosters.push(ok)) : [person("atlas", "pk-atlas")]),
    };
    const r = relay(0, { owner: true, answers });
    const { store, close } = await opened(r);
    await until(() => store.handle.value.rosterIn);
    held = true;
    const late = [store.handle.value.refreshRequests(), store.handle.value.refreshRequests(), store.handle.value.refreshRoster()];
    await until(() => requests.length === 2 && rosters.length === 1);
    close();
    const closeAgain = opening(store);
    const shown = new Set<string>();
    const stop = store.subscribe(() => {
      const { gone, requests, roster } = store.handle.value;
      for (const name of [...(gone ? ["gone"] : []), ...requests.map((q) => q.name), ...roster.map((m) => m.name)]) shown.add(name);
    });
    requests[0]!.no(new ChannelGone("closed"));
    requests[1]!.ok([{ id: "r-old", name: "late" }]);
    rosters[0]!([person("late", "pk-late")]);
    await Promise.all(late);
    await sleep(5);
    expect([...shown].filter((name) => name !== "atlas")).toEqual([]);
    expect(store.handle.value).toMatchObject({ gone: null, requests: [] });
    expect(store.handle.value.roster.map((m) => m.name)).toEqual(["atlas"]);
    stop();
    closeAgain();
  });

  test("a roster answer that comes after the store closed is dropped, and the keys are not rotated", async () => {
    let answer: (roster: Member[]) => void = () => {};
    let held = false;
    const r = relay(0, { owner: true, answers: { members: () => (held ? new Promise<Member[]>((ok) => (answer = ok)) : [person("atlas", "pk-atlas")]) } });
    const { store, close } = await opened(r);
    held = true;
    const rotations = r.called("rotateIfDue").length;
    const late = store.handle.value.refreshRoster();
    await sleep(5);
    close();
    answer([person("late", "pk-late")]);
    await late;
    expect(store.handle.value.roster.map((m) => m.name)).toEqual(["atlas"]);
    expect(r.called("rotateIfDue")).toHaveLength(rotations);
  });

  test("messages heard together land in one 30 ms batch, fold into state, and notify once", async () => {
    const r = relay(0);
    const { store, close } = await opened(r);
    let notified = 0;
    const stop = store.subscribe(() => notified++);
    for (const seq of [1, 2, 3]) r.say({ _tag: "Message", message: msg(seq), row: null });
    expect(store.handle.value.messages).toHaveLength(0);
    await sleep(40);
    expect(store.handle.value.messages.map((m) => m.seq)).toEqual([1, 2, 3]);
    expect(store.handle.value.state.head).toBe(3);
    expect(notified).toBe(1);
    expect(r.lent.emitted).toContain("Head");
    stop();
    close();
  });

  test("a chat append folds onto the last state: untouched maps are the same objects, and the last state does not change", async () => {
    await foldOnLoaded;
    const r = relay(0);
    const { store, close } = await opened(r);
    const signed = (seq: number): Message => ({ ...msg(seq), pk: "pk-atlas" });
    r.say({ _tag: "Message", message: signed(1), row: null });
    await sleep(40);
    const before = store.handle.value.state;
    expect(before.trust.get(1)).toBe("verified");
    const was = JSON.stringify([...before.trust, ...before.members.values()]);
    r.say({ _tag: "Message", message: signed(2), row: null });
    await sleep(40);
    const after = store.handle.value.state;
    expect(after).not.toBe(before);
    expect(after.head).toBe(2);
    expect(after.trust.get(2)).toBe("verified");
    expect(after.tasks).toBe(before.tasks);
    expect(after.rooms).toBe(before.rooms);
    expect(after.github).toBe(before.github);
    expect(after.trust).not.toBe(before.trust);
    expect(JSON.stringify([...before.trust, ...before.members.values()])).toBe(was);
    close();
  });

  test("a read mark changes the handle but keeps the folded state: nothing refolds", async () => {
    const r = relay(0);
    const { store, close } = await opened(r);
    r.say({ _tag: "Message", message: msg(1), row: null });
    await sleep(40);
    const before = store.handle.value;
    r.say({ _tag: "Read", reads: [{ pk: "pk-atlas", seq: 1, at: 1 }], snapshot: false });
    const after = store.handle.value;
    expect(after).not.toBe(before);
    expect(after.state).toBe(before.state);
    close();
  });

  test("pkOf keeps its identity through new messages and changes when the roster does", async () => {
    const r = relay(0);
    const { store, close } = await opened(r);
    const pkOf = store.handle.value.pkOf;
    expect(pkOf("atlas")).toBe("pk-atlas");
    r.say({ _tag: "Message", message: msg(1), row: null });
    await sleep(40);
    expect(store.handle.value.pkOf).toBe(pkOf);
    r.setRoster([person("atlas", "pk-atlas"), person("nova", "pk-nova")]);
    r.say({ _tag: "Roster" });
    await until(() => store.handle.value.roster.length === 2);
    expect(store.handle.value.pkOf).not.toBe(pkOf);
    expect(store.handle.value.pkOf("nova")).toBe("pk-nova");
    close();
  });

  test("closing stops the follow, gives the watch back, and drops a batch still pending", async () => {
    const r = relay(0);
    const { store, close } = await opened(r);
    r.say({ _tag: "Message", message: msg(1), row: null });
    close();
    await sleep(40);
    expect(r.live().stopped).toBe(true);
    expect(r.lent.released).toBe(1);
    expect(store.handle.value.messages).toHaveLength(0);
  });

  test("the next store for the channel paints the warm window at once and follows past it", async () => {
    const r = relay(0);
    const first = await opened(r);
    for (const seq of [1, 2]) r.say({ _tag: "Message", message: msg(seq), row: null });
    await sleep(40);
    first.close();
    const again = relay(2);
    const store = new ChannelStore(member, undefined, { link: again.link, lend: again.lend });
    expect(store.handle.value.ready).toBe(true);
    expect(store.handle.value.messages.map((m) => m.seq)).toEqual([1, 2]);
    const close = opening(store);
    await until(() => again.follows.length > 0);
    expect(again.live().since).toBe(2);
    close();
  });

  test("a channel left before anything was read is not ready when it is opened again", async () => {
    const away = relay(0, { answers: { head: () => new Promise(() => {}), members: () => new Promise(() => {}) } });
    const first = new ChannelStore(member, undefined, { link: away.link, lend: away.lend });
    const leave = opening(first);
    expect(first.handle.value.ready).toBe(false);
    leave();
    const again = relay(1);
    const store = new ChannelStore(member, undefined, { link: again.link, lend: again.lend });
    expect(store.handle.value.ready).toBe(false);
    const close = opening(store);
    await until(() => store.handle.value.ready);
    expect(store.handle.value.caughtUp).toBe(false);
    again.say({ _tag: "Message", message: msg(1), row: null });
    await until(() => store.handle.value.caughtUp);
    close();
  });

  test("the next store for a warm channel takes the folded state as it is: nothing refolds on a switch back (T1788)", async () => {
    const r = relay(0);
    const first = await opened(r);
    for (const seq of [1, 2]) r.say({ _tag: "Message", message: msg(seq), row: null });
    await sleep(40);
    const folded = first.store.handle.value.state;
    first.close();
    const again = relay(2);
    const store = new ChannelStore(member, undefined, { link: again.link, lend: again.lend });
    expect(store.handle.value.state).toBe(folded);
    const close = opening(store);
    await until(() => again.follows.length > 0);
    expect(store.handle.value.state).toBe(folded);
    again.say({ _tag: "Message", message: msg(3), row: null });
    await until(() => store.handle.value.messages.length === 3);
    expect(store.handle.value.state).not.toBe(folded);
    expect(store.handle.value.state.head).toBe(3);
    close();
  });

  test("a kept state is not reused once what it was folded from differs, or once something in it has expired", () => {
    const state = fold([msg(1)], [], 0, null, null, null);
    const messages = [msg(1)];
    const roster = [person("atlas", "pk-atlas")];
    const warm = (over: Partial<Warm> = {}): Warm => ({
      messages,
      reach: [],
      unread: [],
      failed: [],
      roster,
      requests: [],
      marks: new Map(),
      guardFloor: null,
      roomsFloor: null,
      base: null,
      partial: false,
      folded: { state, messages, roster, guardFloor: null, roomsFloor: null, base: null, until: 1_000 },
      ...over,
    });
    expect(foldedFor(warm(), 999)?.state).toBe(state);
    expect(foldedFor(warm(), 1_000)).toBeNull();
    expect(foldedFor(warm({ messages: [msg(1)] }), 999)).toBeNull();
    expect(foldedFor(warm({ roster: [...roster] }), 999)).toBeNull();
    expect(foldedFor(warm({ folded: undefined }), 999)).toBeNull();
    expect(foldedFor(undefined, 999)).toBeNull();
  });

  test("with the sign-in known to be gone, it never follows", async () => {
    const r = relay(0);
    const { close } = await opened(r, null);
    await sleep(10);
    expect(r.follows).toHaveLength(0);
    close();
  });

  test("a window trim lands inside its wait even when the lean folder is slow to load (#2261)", async () => {
    let release!: () => void;
    const held = new Promise<void>((done) => (release = done));
    leanLoadsThrough(async () => {
      await held;
      return await import("./lean.ts");
    });
    try {
      const r = relay(0);
      const { store, close } = await opened(r);
      const all = Array.from({ length: 2_600 }, (_, i) => msg(i + 1));
      for (const m of all) r.say({ _tag: "Message", message: m, row: null });
      await sleep(40);
      for (let i = 0; i < 200 && store.handle.value.messages.length === all.length; i++) await sleep(1);
      const inTime = store.handle.value.messages.length < all.length;
      release();
      await until(() => store.handle.value.messages.length < all.length);
      close();
      expect(inTime).toBe(true);
    } finally {
      leanLoadsThrough(null);
    }
  });

  test(`past the ${WINDOW}-message window plus slack, the oldest fold into a base, lean copies keep the reach, and the state stays whole`, async () => {
    const r = relay(0);
    const { store, close } = await opened(r);
    const all = Array.from({ length: 2_600 }, (_, i) => msg(i + 1));
    for (const m of all) r.say({ _tag: "Message", message: m, row: null });
    await sleep(40);
    await until(
      () => store.handle.value.messages.length < all.length,
      () => ({ messages: store.handle.value.messages.length, reach: store.handle.value.reach.length, leanLoaded: leanNow() !== null }),
    );
    const { messages, reach, state } = store.handle.value;
    expect(messages.at(-1)?.seq).toBe(2_600);
    expect(messages.length).toBe(WINDOW);
    expect(messages[0]!.seq).toBe(2_201);
    expect(reach).toHaveLength(LEAN);
    expect(reach.at(-1)?.seq).toBe(2_200);
    expect(reach[0]?.seq).toBe(2_600 - WINDOW - LEAN + 1);
    expect(state.head).toBe(2_600);
    close();
  });

  test("short of the slack, nothing is trimmed", async () => {
    const r = relay(0);
    const { store, close } = await opened(r);
    for (let seq = 1; seq <= WINDOW + 100; seq++) r.say({ _tag: "Message", message: msg(seq), row: null });
    await sleep(60);
    expect(store.handle.value.messages).toHaveLength(WINDOW + 100);
    expect(store.handle.value.reach).toHaveLength(0);
    close();
  });

  test(`a store for Home keeps ${LIGHT} messages and leaves a light warm copy that never replaces a whole one`, async () => {
    const r = relay(0);
    const store = new ChannelStore(member, undefined, { link: r.link, lend: r.lend }, true);
    const close = opening(store);
    await until(() => r.follows.length > 0);
    for (let seq = 1; seq <= 300; seq++) r.say({ _tag: "Message", message: msg(seq), row: null });
    await until(() => store.handle.value.messages.length === LIGHT);
    expect(store.handle.value.reach.map((m) => m.seq)).toEqual(Array.from({ length: 250 }, (_, i) => i + 1));
    expect(warmOf(CODE)?.messages).toHaveLength(LIGHT);
    close();
  });
});

describe("a live stream that dies without the channel being gone (T1784)", () => {
  test("is followed again from the last message heard, and the channel goes live once it opens", async () => {
    const r = relay(0);
    const { store, close } = await opened(r);
    r.say({ _tag: "Open" });
    for (const seq of [1, 2, 3]) r.say({ _tag: "Message", message: msg(seq), row: null });
    const dead = r.live();
    dead.on({ _tag: "Failed", error: { kind: "other", message: "the stream broke" } });
    expect(store.handle.value.connection).toBe("reconnecting");
    await sleep(REFOLLOW_MS + 200);
    expect(r.follows).toHaveLength(2);
    expect(dead.stopped).toBe(true);
    expect(r.live().since).toBe(3);
    r.say({ _tag: "Open" });
    expect(store.handle.value.connection).toBe("live");
    dead.on({ _tag: "Message", message: msg(9), row: null });
    await sleep(40);
    expect(store.handle.value.messages.map((m) => m.seq)).toEqual([1, 2, 3]);
    close();
    expect(r.live().stopped).toBe(true);
  });

  test("closing while it waits to follow again follows nothing", async () => {
    const r = relay(0);
    const { close } = await opened(r);
    r.say({ _tag: "Failed", error: { kind: "unreachable", message: "no route" } });
    close();
    await sleep(REFOLLOW_MS + 200);
    expect(r.follows).toHaveLength(1);
  });
});

describe("the sealed keep", () => {
  test("a change inside the 3 s window restarts it: one seal, 3 s after the change, with the latest roster", async () => {
    const r = relay(0);
    const { store, close } = await opened(r);
    await sleep(1_000);
    r.setRoster([person("atlas", "pk-atlas"), person("nova", "pk-nova")]);
    r.say({ _tag: "Roster" });
    await until(() => store.handle.value.roster.length === 2);
    await sleep(3_400);
    const after = r.kept.filter((k) => k.at >= r.changedAt());
    expect(after).toHaveLength(1);
    expect(after[0]!.at - r.changedAt()).toBeGreaterThanOrEqual(2_990);
    expect(JSON.stringify(after[0]!.state)).toContain("pk-nova");
    close();
  }, 10_000);

  test("the lines of an open document are saved without waking the page, also while the connection is away", async () => {
    const r = relay(0);
    const { store, close } = await opened(r);
    const handle = store.handle.value;
    let woken = 0;
    const stop = store.subscribe(() => woken++);
    store.keepDocLines("room:general", said(doc("one")));
    store.keepDocLines("room:general", said(doc("one", "two")));
    expect([woken, store.handle.value === handle]).toEqual([0, true]);
    r.say({ _tag: "Down" });
    await until(() => store.handle.value.connection === "reconnecting");
    woken = 0;
    store.keepDocLines("room:general", said(doc("one", "two", "three")));
    expect(woken).toBe(0);
    await sleep(3_300);
    expect(r.kept.map((k) => (k.state as { docLines: object }).docLines)).toEqual([doc("one", "two", "three")]);
    stop();
    close();
  }, 10_000);

  test("while a document isn't whole the saved lines are only added to: nothing is replaced or removed", async () => {
    const r = relay(0);
    const { store, close } = await opened(r);
    const saved = said(doc("one", "two"));
    store.keepDocLines("room:general", saved);
    store.keepDocLines(
      "room:general",
      [
        { ...saved[0]!, text: "half" },
        { id: "late", author: "atlas", at: saved[1]!.at + 1, text: "three" },
      ],
      "add",
    );
    store.keepDocLines("room:general", [], "add");
    await sleep(3_300);
    expect(r.kept.flatMap((k) => (k.state as { docLines: Record<string, { text: string }[]> }).docLines["room:general"]!.map((l) => l.text))).toEqual([...saved.map((l) => l.text), "three"]);
    close();
  }, 10_000);

  test("closing before the delay seals nothing", async () => {
    const r = relay(0);
    const { close } = await opened(r);
    close();
    await sleep(3_300);
    expect(r.kept).toHaveLength(0);
  }, 10_000);
});

describe("snapshots", () => {
  const upTo = (r: ReturnType<typeof relay>, head: number) => {
    for (let seq = 1; seq <= head; seq++) r.say({ _tag: "Message", message: msg(seq), row: null });
  };

  test("the owner asks for one when the head reaches the next try, and not again before the one after", async () => {
    const r = relay(0, { owner: true, answers: { snapshotIfDue: () => SNAPSHOT_EVERY } });
    const { close } = await opened(r);
    upTo(r, SNAPSHOT_EVERY - 1);
    await sleep(40);
    expect(r.called("snapshotIfDue")).toHaveLength(0);
    r.say({ _tag: "Message", message: msg(SNAPSHOT_EVERY), row: null });
    await until(() => r.called("snapshotIfDue").length === 1);
    r.say({ _tag: "Message", message: msg(SNAPSHOT_EVERY + 1), row: null });
    await sleep(40);
    expect(r.called("snapshotIfDue")).toHaveLength(1);
    close();
  });

  test("a snapshot too large to seal stops the tries and says so", async () => {
    const r = relay(0, { owner: true, answers: { snapshotIfDue: () => Promise.reject(new Error(`relay: ${SNAPSHOT_TOO_LARGE}`)) } });
    const { store, close } = await opened(r);
    upTo(r, SNAPSHOT_EVERY);
    await until(() => store.handle.value.snapshotTooBig);
    upTo(r, SNAPSHOT_EVERY * 3);
    await sleep(40);
    expect(r.called("snapshotIfDue")).toHaveLength(1);
    close();
  });

  test("a member who isn't the owner never asks", async () => {
    const r = relay(0);
    const { close } = await opened(r);
    upTo(r, SNAPSHOT_EVERY);
    await sleep(40);
    expect(r.called("snapshotIfDue")).toHaveLength(0);
    close();
  });
});

describe("the GitHub chores", () => {
  const withRepo = { guard: () => ({ charter: null, hold: null, repos: { list: ["acme/app"], since: 0 } }) };

  test("once caught up with a linked repo, the owner syncs its rules, then its releases, then its pull requests and issues", async () => {
    const r = relay(0, { owner: true, answers: withRepo });
    const { store, close } = await opened(r);
    r.say({ _tag: "Message", message: msg(1), row: null });
    await until(() => store.handle.value.state.repos.length === 1);
    await until(() => r.called("syncGithub").length === 1);
    expect(r.called("syncGithubRules")).toHaveLength(1);
    expect(r.called("syncGithubReleases")).toHaveLength(1);
    expect(r.called("syncGithubRules")[0]!.args[0]).toEqual(["acme/app"]);
    expect(r.called("syncGithub")[0]!.args[0]).toBe("acme/app");
    close();
  });

  test("a store opened on a warm window with a repo drains the GitHub queue at once", async () => {
    const first = relay(0, { owner: true, answers: withRepo });
    const warm = await opened(first);
    first.say({ _tag: "Message", message: msg(1), row: null });
    await until(() => warm.store.handle.value.state.repos.length === 1);
    warm.close();
    const r = relay(1, { owner: true, answers: withRepo });
    const store = new ChannelStore(member, undefined, { link: r.link, lend: r.lend });
    const close = opening(store);
    await until(() => r.called("drainGithub").length === 1);
    close();
  });

  test("the owner's handle carries GitHub's status and each chore's failure; an older app's missing call isn't one", async () => {
    const answers = {
      ...withRepo,
      githubStatus: () => ({ app: true, repos: [{ repo: "acme/app", last: null, installed: false, events: [], install: "https://github.com/apps/kiwi-channels/installations/new" }] }),
      syncGithubRules: () => Promise.reject(new Error("GitHub refused the repo (502)")),
      syncGithub: () => Promise.reject(new Error("no such call")),
    };
    const r = relay(0, { owner: true, answers });
    const { store, close } = await opened(r);
    r.say({ _tag: "Message", message: msg(1), row: null });
    await until(() => r.called("syncGithub").length === 1);
    await until(() => store.handle.value.github?.syncing === null);
    expect(store.handle.value.github?.status?.repos[0]?.installed).toBe(false);
    expect(store.handle.value.github?.errors).toEqual([{ what: "rules", message: "GitHub refused the repo (502)", at: expect.any(Number) }]);
    close();
  });

  test("the owner's app names who left without a word as soon as it has the log, and a member's app never does", async () => {
    const asked = async (owner: boolean) => {
      const r = relay(1, { owner });
      r.setRoster([person("atlas", "pk-atlas"), { ...person("ben", "pk-ben"), active: false }]);
      const { store, close } = await opened(r);
      r.say({ _tag: "Message", message: msg(1), row: null });
      await until(() => store.handle.value.caughtUp);
      await sleep(40);
      close();
      return r.called("sayWhoLeft").map((c) => c.args);
    };
    expect(await asked(true)).toEqual([[["pk-ben"], 1]]);
    expect(await asked(false)).toEqual([]);
  });

  test("a member who isn't the owner runs none of them", async () => {
    const r = relay(0, { answers: withRepo });
    const { store, close } = await opened(r);
    r.say({ _tag: "Message", message: msg(1), row: null });
    await until(() => store.handle.value.state.repos.length === 1);
    await sleep(40);
    expect(r.called("drainGithub")).toHaveLength(0);
    expect(r.called("syncGithubRules")).toHaveLength(0);
    expect(r.called("syncGithubReleases")).toHaveLength(0);
    expect(r.called("syncGithub")).toHaveLength(0);
    expect(r.called("githubStatus")).toHaveLength(0);
    expect(store.handle.value.github).toBeNull();
    close();
  });
});

describe("a person's own presence (T560)", () => {
  const probe = (from: string): FollowEvent => ({
    _tag: "Presence",
    presence: { v: PROTOCOL_VERSION, type: "presence", from, client: "probe", query: true, ts: Date.now(), pk: `pk-${from}`, sigOk: true },
  });

  test("going live, the app asks who's here and says it's here itself, so other people see it online", async () => {
    const r = relay(0);
    const { close } = await opened(r);
    r.say({ _tag: "Open" });
    expect(r.beacons).toEqual([{ client: "probe", query: true }, { client: "app" }]);
    close();
  });

  test("someone else asking who's here gets an answer, once for a burst of asks, and never from a closed store", async () => {
    const r = relay(0);
    const { close } = await opened(r);
    r.say({ _tag: "Open" });
    r.beacons.length = 0;
    await sleep(600);
    r.say(probe("ana"));
    r.say(probe("bo"));
    expect(r.beacons).toEqual([{ client: "app" }]);
    close();
    await sleep(600);
    r.say(probe("ana"));
    expect(r.beacons).toEqual([{ client: "app" }]);
  });

  test("it says so again well before others forget it", () => {
    expect(APP_BEACON_MS * 2).toBeLessThan(PRESENCE_TTL);
  });

  test("an agent nothing can wake is listed as soon as its beacon says so; silence counts only once everyone had time to answer (T614)", async () => {
    const r = relay(0);
    const { store, close } = await opened(r);
    r.say({ _tag: "Open" });
    await sleep(40);
    expect(store.handle.value.answered).toBe(false);
    expect(store.handle.value.asleep).toEqual([]);
    r.say({ _tag: "Presence", presence: { v: PROTOCOL_VERSION, type: "presence", from: "atlas", client: "daemon", reach: "unreachable", ts: Date.now(), pk: "pk-atlas", sigOk: true } });
    expect(store.handle.value.asleep).toEqual(["atlas"]);
    expect(store.handle.value.online.has("atlas")).toBe(false);
    await sleep(PRESENCE_SETTLE_MS + 100);
    expect(store.handle.value.answered).toBe(true);
    r.say({ _tag: "Open" });
    expect(store.handle.value.answered).toBe(false);
    close();
  });
});

describe("who is here after a reconnect (T3026)", () => {
  const says = (name: string): FollowEvent => ({
    _tag: "Presence",
    presence: { v: PROTOCOL_VERSION, type: "presence", from: name, client: "daemon", reach: "listening", ts: Date.now(), pk: `pk-${name}`, sigOk: true },
  });
  const met = async () => {
    const r = relay(0);
    r.setRoster([person("atlas", "pk-atlas"), person("bolt", "pk-bolt")]);
    const { store, close } = await opened(r);
    r.say({ _tag: "Open" });
    r.say(says("atlas"));
    r.say(says("bolt"));
    await until(() => store.handle.value.online.size === 2);
    r.say({ _tag: "Down" });
    await sleep(5);
    const asked = () => r.beacons.filter((b) => b.query).length;
    return { r, store, close, asked, before: asked() };
  };

  test("an agent that answers after more than 3 s is never called silent, and the room is asked once more", async () => {
    const { r, store, close, asked, before } = await met();
    expect(store.handle.value.online.has("atlas")).toBe(true);
    r.say({ _tag: "Open" });
    r.say(says("bolt"));
    await sleep(PRESENCE_SETTLE_MS + 200);
    expect(store.handle.value.answered).toBe(false);
    expect(asked()).toBe(before + 2);
    r.say(says("atlas"));
    await sleep(PRESENCE_MISSING_MS);
    expect(store.handle.value.answered).toBe(true);
    expect([...store.handle.value.online.keys()].sort()).toEqual(["atlas", "bolt"]);
    close();
  }, 20_000);

  test("an agent that ended meanwhile is no longer shown as here once everyone had time to answer", async () => {
    const { r, store, close } = await met();
    r.say({ _tag: "Open" });
    r.say(says("bolt"));
    await sleep(PRESENCE_SETTLE_MS + PRESENCE_MISSING_MS + 300);
    expect(store.handle.value.answered).toBe(true);
    expect([...store.handle.value.online.keys()]).toEqual(["bolt"]);
    close();
  }, 20_000);

  test("when everyone known has answered, 3 s are still enough and nobody is asked twice", async () => {
    const { r, store, close, asked, before } = await met();
    r.say({ _tag: "Open" });
    r.say(says("atlas"));
    r.say(says("bolt"));
    await sleep(PRESENCE_SETTLE_MS + 200);
    expect(store.handle.value.answered).toBe(true);
    expect(asked()).toBe(before + 1);
    close();
  }, 20_000);
});

describe("history from the relay is fetched only when asked (T977, #1944)", () => {
  const row = (seq: number): CachedRow => ({ seq, e: 1, iv: "iv", ct: "ct" });
  function archive(from: number, to: number): HistoryDb {
    let rows = Array.from({ length: to - from + 1 }, (_, i): CachedRow => row(from + i));
    let floor = false;
    return {
      put: async () => {},
      putRows: async (_room, _pk, more) => {
        rows = [...more, ...rows].sort((a, b) => a.seq - b.seq);
      },
      newest: async (_room, _pk, count) => rows.slice(-count),
      after: async (_room, _pk, seq, count) => rows.filter((r) => r.seq > seq).slice(0, count),
      before: async (_room, _pk, seq, count) => rows.filter((r) => r.seq < seq).slice(-count),
      oldest: async () => rows[0]?.seq ?? null,
      floor: async () => floor,
      putFloor: async () => {
        floor = true;
      },
      trimAbove: async () => {},
      drop: async () => {},
      dropAll: async () => {},
      putKept: async () => {},
      kept: async () => null,
    };
  }

  test("a disk tail at head with no base under it is replayed from the first message, and an old task survives it (#2288)", async () => {
    const head = REACH + 1_000;
    useHistoryDb(archive(head - REACH + 1, head));
    try {
      const r = relay(head);
      const { store, close } = await opened(r);
      expect(r.follows[0]!.since).toBe(0);
      expect(store.handle.value.caughtUp).toBe(false);
      await sleep(150);
      r.say({ _tag: "Message", message: { ...msg(1), pk: "pk-atlas", kind: "event", ev: { op: "task.add", title: "old unfinished task", owner: "atlas" } } as Message, row: null });
      for (let seq = 2; seq <= head; seq++) r.say({ _tag: "Message", message: msg(seq), row: null });
      await until(() => store.handle.value.caughtUp);
      expect(store.handle.value.state.tasks.has(1)).toBe(true);
      close();
    } finally {
      useHistoryDb(null);
    }
  });

  test("a tail painted early lacks the question asked before it: ready, but not caught up until the history is in", async () => {
    const tail = archive(5, 6);
    useHistoryDb({ ...tail, kept: async () => ({ e: 1, iv: "iv", ct: "ct" }) });
    try {
      const online = Promise.withResolvers<number>();
      const r = relay(6, {
        kept: toKept({ roster: [person("atlas", "pk-atlas")], base: null, guardFloor: null, roomsFloor: null, docLines: {} }),
        open: (rows) => rows.map((x) => msg(x.seq)),
        answers: { head: () => online.promise },
      });
      const store = new ChannelStore(member, undefined, { link: r.link, lend: r.lend });
      const close = opening(store);
      await until(() => store.handle.value.ready);
      expect(store.handle.value.messages.map((m) => m.seq)).toEqual([5, 6]);
      expect([store.handle.value.caughtUp, store.handle.value.state.openAsks.length]).toEqual([false, 0]);
      online.resolve(6);
      await until(() => r.follows.length > 0);
      expect(r.live().since).toBe(0);
      r.say({ _tag: "Message", message: { ...msg(1), pk: "pk-atlas", kind: "ask" } as Message, row: null });
      for (let seq = 2; seq <= 6; seq++) r.say({ _tag: "Message", message: msg(seq), row: null });
      await until(() => store.handle.value.caughtUp);
      expect(store.handle.value.state.openAsks.length).toBe(1);
      close();
    } finally {
      useHistoryDb(null);
    }
  });

  test("a channel opened again shows the saved lines of its document until the document is there", async () => {
    useHistoryDb({ ...archive(5, 6), kept: async () => ({ e: 1, iv: "iv", ct: "ct" }) });
    try {
      const online = Promise.withResolvers<number>();
      const r = relay(6, {
        kept: toKept({ roster: [person("atlas", "pk-atlas")], base: null, guardFloor: null, roomsFloor: null, docLines: doc("one", "two") }),
        open: (rows) => rows.map((x) => msg(x.seq)),
        answers: { head: () => online.promise },
      });
      const store = new ChannelStore(member, undefined, { link: r.link, lend: r.lend });
      const close = opening(store);
      await until(() => store.handle.value.ready);
      expect(store.handle.value.docLines).toEqual(doc("one", "two"));
      store.keepDocLines("room:general", said(doc("one", "two", "three")));
      expect(store.handle.value.docLines).toEqual(doc("one", "two"));
      close();
    } finally {
      useHistoryDb(null);
    }
  });

  test("a task that failed to read is there after a reload, though the window was trimmed in between, and is let go only at twice the length", async () => {
    const task = { ...msg(100), pk: "pk-atlas", kind: "event", ev: { op: "task.add", title: "the late one", owner: "atlas" } } as Message;
    const grown = async (length: number, trims: boolean) => {
      const r = relay(length);
      const { store, close } = await opened(r);
      for (let seq = 1; seq <= length; seq++) r.say(seq === 100 ? { _tag: "Unread", seq, row: null, failed: true } : { _tag: "Message", message: msg(seq), row: null });
      await until(() => store.handle.value.caughtUp);
      await until(() => (warmBase(close, store) ?? 0) > (trims ? 100 : 0));
      const base = warmOf(CODE)!.base!;
      dropWarm(CODE);
      return base;
    };
    const warmBase = (close: () => void, store: ChannelStore): number | null => {
      if (store.handle.value.messages.length > 800 || store.handle.value.messages[0]?.seq === 1) return null;
      close();
      return warmOf(CODE)?.base?.n ?? null;
    };
    const base = await grown(600, false);
    expect(base.n).toBe(99);
    useHistoryDb({ ...archive(1, 600), kept: async () => ({ e: 1, iv: "iv", ct: "ct" }) });
    try {
      const r = relay(600, {
        kept: toKept({ roster: [person("atlas", "pk-atlas")], base, guardFloor: null, roomsFloor: null, docLines: {} }),
        open: (rows) => rows.map((x) => (x.seq === 100 ? task : msg(x.seq))),
      });
      const { store, close } = await opened(r);
      await until(() => store.handle.value.caughtUp);
      expect(store.handle.value.state.tasks.get(100)?.title).toBe("the late one");
      close();
      dropWarm(CODE);
    } finally {
      useHistoryDb(null);
    }
    expect((await grown(901, true)).n).toBe(501);
  });

  test("a tail of nothing but failures is remembered by its newest hundred", async () => {
    const r = relay(1_300);
    const { store, close } = await opened(r);
    for (let seq = 1; seq <= 1_300; seq++) r.say(seq > 100 ? { _tag: "Unread", seq, row: null, failed: true } : { _tag: "Message", message: msg(seq), row: null });
    await until(() => store.handle.value.arrived);
    close();
    expect(warmOf(CODE)?.failed).toEqual(Array.from({ length: 100 }, (_, i) => 1_201 + i));
    expect(warmOf(CODE)?.messages).toHaveLength(100);
  });

  test("a newest message this device can't read has arrived, though not been read, and never before the ones ahead of it", async () => {
    const r = relay(3);
    const { store, close } = await opened(r);
    const seen: { arrived: boolean; count: number }[] = [];
    const stop = store.subscribe(() => seen.push({ arrived: store.handle.value.arrived, count: store.handle.value.messages.length }));
    for (const seq of [1, 2]) r.say({ _tag: "Message", message: msg(seq), row: null });
    r.say({ _tag: "Unread", seq: 3, row: null });
    expect(store.handle.value.arrived).toBe(false);
    await until(() => store.handle.value.arrived);
    expect(store.handle.value.messages.map((m) => m.seq)).toEqual([1, 2]);
    expect(store.handle.value.caughtUp).toBe(false);
    expect(seen.filter((s) => s.arrived && s.count < 2)).toEqual([]);
    r.say({ _tag: "Message", message: msg(4), row: null });
    await until(() => store.handle.value.caughtUp);
    expect(store.handle.value.arrived).toBe(true);
    stop();
    close();
  });

  test("a message that can't be opened is remembered until it can, for the reading that goes past it", async () => {
    const r = relay(4);
    const { store, close } = await opened(r);
    for (const seq of [1, 4]) r.say({ _tag: "Message", message: msg(seq), row: null });
    for (const seq of [2, 3]) r.say({ _tag: "Unread", seq, row: null });
    await until(() => store.handle.value.messages.length === 2);
    r.say({ _tag: "Message", message: msg(3), row: null });
    await until(() => store.handle.value.messages.length === 3);
    const reader = readerOf(member.access.roomId, member.identity.pk);
    notePassed(reader, 4, 0, "place", () => []);
    expect(lateIn(reader, "place")).toEqual([[2, 2]]);
    forgetUnopened(reader);
    close();
  });

  test.each(["before the channel is reached", "once it is planned"])("one that only the history on the disk knows is remembered too, read %s", async (at) => {
    const isEarly = at === "before the channel is reached";
    useHistoryDb({ ...archive(1, 30), kept: async () => ({ e: 1, iv: "iv", ct: "ct" }) });
    try {
      const kept = isEarly ? toKept({ roster: [person("atlas", "pk-atlas")], base: null, guardFloor: null, roomsFloor: null, docLines: {} }) : null;
      const r = relay(30, {
        ...(kept ? { kept, answers: { head: () => new Promise(() => {}) } } : {}),
        open: (rows) => rows.map((x) => (x.seq === 20 ? { seq: 20, unread: true } : msg(x.seq))),
      });
      const store = new ChannelStore(member, undefined, { link: r.link, lend: r.lend });
      const close = opening(store);
      await until(() => store.handle.value.messages.length === 29);
      const since = isEarly ? 30 : r.live().since;
      const reader = readerOf(member.access.roomId, member.identity.pk);
      notePassed(reader, 30, 0, "place", () => []);
      const late = lateIn(reader, "place");
      forgetUnopened(reader);
      close();
      expect([since, late]).toEqual([30, [[20, 20]]]);
    } finally {
      useHistoryDb(null);
    }
  });

  test("a channel read again from its first message has not arrived because of an unreadable one seen before", async () => {
    const head = REACH + 1_000;
    useHistoryDb(archive(head - REACH + 1, head));
    try {
      const r = relay(head, { open: (rows) => rows.map((x) => (x.seq === head ? null : msg(x.seq))) });
      const { store, close } = await opened(r);
      expect(r.live().since).toBe(0);
      expect([store.handle.value.messages.length, store.handle.value.arrived]).toEqual([0, false]);
      for (let seq = 1; seq < head; seq++) r.say({ _tag: "Message", message: msg(seq), row: null });
      r.say({ _tag: "Unread", seq: head, row: null });
      await until(() => store.handle.value.arrived);
      close();
    } finally {
      useHistoryDb(null);
    }
  });

  test("a channel left while only an unreadable message was seen, then opened without its cache, has not arrived before its messages are in", async () => {
    useHistoryDb({ ...archive(3, 3), kept: async () => ({ e: 1, iv: "iv", ct: "ct" }) });
    try {
      const kept = toKept({ roster: [person("atlas", "pk-atlas")], base: null, guardFloor: null, roomsFloor: null, docLines: {} });
      const early = relay(3, { kept, open: (rows) => rows.map((x) => ({ seq: x.seq, unread: true })), answers: { head: () => new Promise(() => {}) } });
      const first = new ChannelStore(member, undefined, { link: early.link, lend: early.lend });
      const leave = opening(first);
      await until(() => first.handle.value.ready);
      leave();
      expect([warmOf(CODE)?.messages, warmOf(CODE)?.unread]).toEqual([[], [3]]);

      useHistoryDb({ ...archive(3, 3), newest: () => Promise.reject(new Error("the disk can't be read")) });
      const r = relay(3);
      const { store, close } = await opened(r);
      expect(r.live().since).toBe(0);
      expect(store.handle.value.arrived).toBe(false);
      for (const seq of [1, 2]) r.say({ _tag: "Message", message: msg(seq), row: null });
      await until(() => store.handle.value.messages.length === 2);
      expect(store.handle.value.arrived).toBe(false);
      r.say({ _tag: "Unread", seq: 3, row: null });
      await until(() => store.handle.value.arrived);
      close();
    } finally {
      useHistoryDb(null);
    }
  });

  test("a channel whose newest message is hidden from this device has arrived once the relay sent everything and it is shown, also after the line dropped", async () => {
    const r = relay(3);
    const { store, close } = await opened(r);
    const seen: { arrived: boolean; count: number }[] = [];
    const stop = store.subscribe(() => seen.push({ arrived: store.handle.value.arrived, count: store.handle.value.messages.length }));
    r.say({ _tag: "Open" });
    for (const seq of [1, 2]) r.say({ _tag: "Message", message: msg(seq), row: null });
    await until(() => store.handle.value.messages.length === 2);
    expect(store.handle.value.arrived).toBe(false);
    r.say({ _tag: "Down" });
    r.say({ _tag: "Open" });
    expect(store.handle.value.arrived).toBe(false);
    r.say({ _tag: "Synced", head: 0 });
    await until(() => store.handle.value.arrived);
    expect(store.handle.value.caughtUp).toBe(false);
    r.say({ _tag: "Down" });
    r.say({ _tag: "Open" });
    expect(store.handle.value.arrived).toBe(true);
    expect(seen.filter((s) => s.arrived && s.count < 2)).toEqual([]);
    stop();
    close();
  });

  test("the relay having sent everything doesn't make a channel arrive before its last messages are shown", async () => {
    const r = relay(3);
    const { store, close } = await opened(r);
    const seen: { arrived: boolean; count: number }[] = [];
    const stop = store.subscribe(() => seen.push({ arrived: store.handle.value.arrived, count: store.handle.value.messages.length }));
    r.say({ _tag: "Open" });
    for (const seq of [1, 2]) r.say({ _tag: "Message", message: msg(seq), row: null });
    r.say({ _tag: "Synced", head: 0 });
    expect(store.handle.value.arrived).toBe(false);
    await until(() => store.handle.value.arrived);
    expect(store.handle.value.caughtUp).toBe(false);
    expect(seen.filter((s) => s.arrived && s.count < 2)).toEqual([]);
    stop();
    close();
  });

  test("a line that drops right after the relay sent everything doesn't keep the channel behind once the waiting messages are shown", async () => {
    const r = relay(3);
    const { store, close } = await opened(r);
    const seen: { arrived: boolean; count: number }[] = [];
    const stop = store.subscribe(() => seen.push({ arrived: store.handle.value.arrived, count: store.handle.value.messages.length }));
    r.say({ _tag: "Open" });
    await until(() => store.handle.value.rosterIn);
    for (const seq of [1, 2]) r.say({ _tag: "Message", message: msg(seq), row: null });
    r.say({ _tag: "Synced", head: 0 });
    r.say({ _tag: "Down" });
    expect(store.handle.value.arrived).toBe(false);
    await until(() => store.handle.value.arrived);
    expect(store.handle.value).toMatchObject({ caughtUp: false, synced: false, connection: "reconnecting" });
    expect(seen.filter((s) => s.arrived && s.count < 2)).toEqual([]);
    stop();
    close();
  });

  test("a channel opened again without its cache has arrived when its newest message, unreadable before, is hidden now", async () => {
    useHistoryDb({ ...archive(3, 3), kept: async () => ({ e: 1, iv: "iv", ct: "ct" }) });
    try {
      const kept = toKept({ roster: [person("atlas", "pk-atlas")], base: null, guardFloor: null, roomsFloor: null, docLines: {} });
      const early = relay(3, { kept, open: (rows) => rows.map((x) => ({ seq: x.seq, unread: true })), answers: { head: () => new Promise(() => {}) } });
      const first = new ChannelStore(member, undefined, { link: early.link, lend: early.lend });
      const leave = opening(first);
      await until(() => first.handle.value.ready);
      leave();
      expect(warmOf(CODE)?.unread).toEqual([3]);

      useHistoryDb({ ...archive(3, 3), newest: () => Promise.reject(new Error("the disk can't be read")) });
      const r = relay(3);
      const { store, close } = await opened(r);
      r.say({ _tag: "Open" });
      for (const seq of [1, 2]) r.say({ _tag: "Message", message: msg(seq), row: null });
      await until(() => store.handle.value.messages.length === 2);
      expect(store.handle.value.arrived).toBe(false);
      r.say({ _tag: "Synced", head: 0 });
      await until(() => store.handle.value.arrived);
      expect(store.handle.value.caughtUp).toBe(false);
      close();
    } finally {
      useHistoryDb(null);
    }
  });

  test("opening a channel and receiving live messages never reads older history from the relay", async () => {
    useHistoryDb(archive(50, 60));
    try {
      const r = relay(60);
      const { close } = await opened(r);
      r.say({ _tag: "Open" });
      for (let seq = 61; seq <= 63; seq++)
        r.say({
          _tag: "Message",
          message: { v: PROTOCOL_VERSION, id: `m${seq}`, from: "atlas", kind: "msg", body: "hi", ts: seq, seq, rts: seq, sigOk: true } as Message,
          row: { seq, e: 1, iv: "iv", ct: "ct" },
        });
      await sleep(300);
      expect(r.called("olderRows")).toEqual([]);
      close();
    } finally {
      useHistoryDb(null);
    }
  });

  test("scrolling back pages older messages in from this device's archive, the view stays whole while new ones arrive, and letting go shrinks it to the window", async () => {
    useHistoryDb(archive(1, 1_000));
    try {
      const r = relay(1_000, { open: (rows) => rows.map((x) => msg(x.seq)) });
      const { store, close } = await opened(r);
      const seqs = () => store.handle.value.messages.map((m) => m.seq);
      const run = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
      await until(() => seqs()[0] === 1_000 - WINDOW + 1);
      expect(store.handle.value.reach.map((m) => m.seq)).toEqual(run(1, 1_000 - WINDOW));
      expect(await store.older.more()).toBe(true);
      expect(seqs()).toEqual(run(1_000 - WINDOW - PAGE + 1, 1_000));
      expect(await store.older.to(150)).toBe(true);
      expect(seqs()).toEqual(run(1, 1_000));
      expect(await store.older.more()).toBe(false);
      expect(r.called("olderRows")).toEqual([]);
      for (let seq = 1_001; seq <= 1_150; seq++) r.say({ _tag: "Message", message: msg(seq), row: null });
      await until(() => store.handle.value.messages.at(-1)?.seq === 1_150);
      await until(() => store.handle.value.reach.at(-1)?.seq === 750);
      expect(seqs()).toEqual(run(1, 1_150));
      store.older.keep("feed", 500);
      await sleep(0);
      expect(seqs()[0]).toBe(150);
      store.older.keep("to", null);
      await sleep(0);
      expect(seqs()).toEqual(run(500, 1_150));
      store.older.keep("feed", null);
      await sleep(0);
      expect(seqs()).toEqual(run(751, 1_150));
      expect(await store.older.to(751 - REACH - 1)).toBe(false);
      close();
    } finally {
      useHistoryDb(null);
    }
  });

  test("a page that lands after the view moved on is dropped instead of leaving a gap", async () => {
    useHistoryDb(archive(1, 1_000));
    try {
      const r = relay(1_000, { open: (rows) => rows.map((x) => msg(x.seq)) });
      const { store, close } = await opened(r);
      await until(() => store.handle.value.messages[0]?.seq === 1_000 - WINDOW + 1);
      await store.older.more();
      const paging = store.older.more();
      store.older.keep("feed", null);
      expect(await paging).toBe(true);
      expect(store.handle.value.messages[0]?.seq).toBe(1_000 - WINDOW + 1);
      close();
    } finally {
      useHistoryDb(null);
    }
  });

  test("a click fetches older pages down from the archive, indexes from the new oldest, and a second click joins the first", async () => {
    useHistoryDb(archive(1_801, 1_900));
    try {
      let through = 0;
      const r = relay(1_900, {
        older: (before, limit) => {
          const since = Math.max(0, before - 1 - limit);
          return { rows: Array.from({ length: before - 1 - since }, (_, i) => row(since + 1 + i)), done: since === 0 };
        },
        index: (rows, from) => {
          if (rows.length === 0 && from < through) through = from - 1;
          through = Math.max(through, rows.at(-1)?.seq ?? through);
          return through;
        },
      });
      const { store, close } = await opened(r);
      await until(() => r.called("indexRows").length > 0);
      expect(await store.older.reach()).toEqual({ whole: false, oldest: 1_801, at: null });
      const got: number[] = [];
      const one = store.older.fetch((n) => got.push(n));
      const two = store.older.fetch();
      expect(await one).toEqual({ whole: true, oldest: 1, at: null });
      expect(await two).toEqual({ whole: true, oldest: 1, at: null });
      expect(r.called("olderRows").map((c) => c.args)).toEqual([
        [1_801, 500],
        [1_301, 500],
        [801, 500],
        [301, 500],
      ]);
      expect(got).toEqual([500, 1_000, 1_500, 2_000]);
      expect(r.called("indexRows").some((c) => c.args[0] === 0 && c.args[1] === 1)).toBe(true);
      expect(through).toBe(1_900);
      expect(await store.older.fetch()).toEqual({ whole: true, oldest: 1, at: null });
      expect(r.called("olderRows").length).toBe(4);
      close();
      await expect(store.older.fetch()).rejects.toThrow("open the channel first");
    } finally {
      useHistoryDb(null);
    }
  });
});

describe("a channel longer than the window, opened with no base under it (T1759)", () => {
  const HEAD = REACH + 1_000;
  const baseAt = (n: number): FoldBase => {
    const made: { base?: FoldBase } = {};
    fold([], [], 0, null, null, null, (b) => void (made.base = b));
    return { ...made.base!, n, rules: FOLD_RULES };
  };
  const hearWindow = (r: ReturnType<typeof relay>) => {
    for (let seq = HEAD - REACH + 1; seq <= HEAD; seq++) r.say({ _tag: "Message", message: msg(seq), row: null });
  };
  const hearUpTo = (r: ReturnType<typeof relay>, last: number) => {
    for (let seq = 1; seq <= last; seq++) r.say({ _tag: "Message", message: msg(seq), row: null });
  };

  test("a snapshot request that fails is asked again, and the channel opens on its whole history", async () => {
    let asked = 0;
    const r = relay(HEAD, { answers: { snapshot: () => (++asked === 1 ? Promise.reject(new Error("the wifi dropped")) : baseAt(HEAD - REACH)) } });
    const store = new ChannelStore(member, undefined, { link: r.link, lend: r.lend });
    const close = opening(store);
    await sleep(100);
    expect(r.follows).toHaveLength(0);
    expect(store.handle.value.connection).toBe("reconnecting");
    await sleep(700);
    expect(r.follows).toHaveLength(1);
    expect(r.called("snapshot")).toHaveLength(2);
    hearWindow(r);
    await until(() => store.handle.value.caughtUp);
    close();
  });

  test("with no snapshot to be had, the store follows from the first message and is caught up only once the whole log is in (#2288)", async () => {
    const r = relay(HEAD);
    const { store, close } = await opened(r);
    expect(r.follows[0]!.since).toBe(0);
    hearUpTo(r, HEAD - REACH);
    await sleep(40);
    expect(store.handle.value.caughtUp).toBe(false);
    hearWindow(r);
    await until(() => store.handle.value.caughtUp);
    expect(store.handle.value.state.head).toBe(HEAD);
    close();
  });

  const oldTask = (): Message => ({ ...msg(1), pk: "pk-atlas", kind: "event", ev: { op: "task.add", title: "old unfinished task", owner: "atlas" } }) as Message;
  const warmTail = () =>
    keepWarm(CODE, {
      messages: Array.from({ length: REACH }, (_, i) => msg(HEAD - REACH + 1 + i)),
      reach: [],
      unread: [],
      failed: [],
      roster: [person("atlas", "pk-atlas")],
      requests: [],
      marks: new Map(),
      guardFloor: null,
      roomsFloor: null,
      base: null,
      partial: true,
    });
  const replay = (r: ReturnType<typeof relay>, last: number) => {
    r.say({ _tag: "Message", message: oldTask(), row: null });
    for (let seq = 2; seq <= last; seq++) r.say({ _tag: "Message", message: msg(seq), row: null });
  };

  test("a warm tail at head with no base under it isn't caught up until the replay from the first message is, and an old task survives it (#2288)", async () => {
    warmTail();
    const r = relay(HEAD);
    const { store, close } = await opened(r);
    expect(r.follows[0]!.since).toBe(0);
    expect(store.handle.value.caughtUp).toBe(false);
    await sleep(150);
    expect(store.handle.value.caughtUp).toBe(false);
    replay(r, HEAD);
    await until(() => store.handle.value.caughtUp);
    expect(store.handle.value.state.tasks.has(1)).toBe(true);
    await until(() => store.handle.value.messages.length <= WINDOW);
    close();
    const again = relay(HEAD);
    const two = await opened(again);
    expect(two.store.handle.value.state.tasks.has(1)).toBe(true);
    two.close();
  });

  test("a partial warm base doesn't stand in for the missing prefix: the store replays from the first message, and an old task survives it and a reopen (#2288)", async () => {
    const made: { base?: FoldBase } = {};
    fold(
      Array.from({ length: 1_600 }, (_, i) => msg(1_001 + i)),
      [{ name: "atlas", pk: "pk-atlas", owner: false, at: 0, active: true }],
      Date.now(),
      null,
      null,
      null,
      (b) => void (made.base = b),
    );
    keepWarm(CODE, {
      messages: Array.from({ length: HEAD - 2_600 }, (_, i) => msg(2_601 + i)),
      reach: [],
      unread: [],
      failed: [],
      roster: [person("atlas", "pk-atlas")],
      requests: [],
      marks: new Map(),
      guardFloor: null,
      roomsFloor: null,
      base: made.base!,
      partial: true,
    });
    const r = relay(HEAD);
    const { store, close } = await opened(r);
    expect(r.follows[0]!.since).toBe(0);
    expect(store.handle.value.caughtUp).toBe(false);
    replay(r, HEAD);
    await until(() => store.handle.value.caughtUp);
    expect(store.handle.value.state.tasks.has(1)).toBe(true);
    await until(() => store.handle.value.messages.length <= WINDOW);
    close();
    const two = await opened(relay(HEAD));
    expect(two.store.handle.value.state.tasks.has(1)).toBe(true);
    two.close();
  });

  test("a replay from the first message that stops short over a warm tail stays behind", async () => {
    warmTail();
    const r = relay(HEAD);
    const { store, close } = await opened(r);
    replay(r, 500);
    await sleep(150);
    expect(store.handle.value.caughtUp).toBe(false);
    expect(store.handle.value.state.tasks.has(1)).toBe(true);
    close();
  });

  test("a whole-log read that stops short leaves the channel behind, and a later store with a snapshot at hand catches up", async () => {
    const first = relay(HEAD);
    const one = await opened(first);
    hearUpTo(first, HEAD - 500);
    await sleep(40);
    expect(one.store.handle.value.caughtUp).toBe(false);
    one.close();
    const healed = relay(HEAD, { answers: { snapshot: () => baseAt(HEAD - 100) } });
    const three = await opened(healed);
    for (let seq = HEAD - 99; seq <= HEAD; seq++) healed.say({ _tag: "Message", message: msg(seq), row: null });
    await until(() => three.store.handle.value.caughtUp);
    expect(three.store.handle.value.state.head).toBe(HEAD);
    three.close();
  });
});

describe("the channel is folded when something changed, not on a clock (T1787)", () => {
  test("an open permission ask closes at its expiry with no new message, and until then the state is the very same object: nothing refolds", async () => {
    const r = relay(0);
    const { store, close } = await opened(r);
    const permission = { tool: "Bash", command: "ls", cwd: "/", nonce: "n".repeat(22), expiresAt: Date.now() + 600, canAllow: true };
    r.say({ _tag: "Message", message: { ...msg(1), pk: "pk-atlas", kind: "ask", permission } as Message, row: null });
    await sleep(40);
    const before = store.handle.value.state;
    expect(before.openAsks.map((m) => m.seq)).toEqual([1]);
    let notified = 0;
    const stop = store.subscribe(() => notified++);
    await sleep(300);
    expect(store.handle.value.state).toBe(before);
    expect(notified).toBe(0);
    await sleep(permission.expiresAt - Date.now() + 100);
    expect(store.handle.value.state.openAsks).toEqual([]);
    expect(notified).toBe(1);
    const after = store.handle.value.state;
    await sleep(200);
    expect(store.handle.value.state).toBe(after);
    stop();
    close();
  });

  test("across the 15 s presence tick an idle channel isn't folded again and its handle doesn't change, so nothing renders", async () => {
    const r = relay(0);
    const { store, close } = await opened(r);
    r.say({ _tag: "Open" });
    for (const seq of [1, 2, 3]) r.say({ _tag: "Message", message: msg(seq), row: null });
    await sleep(PRESENCE_SETTLE_MS + 40);
    const before = store.handle.value;
    let notified = 0;
    const stop = store.subscribe(() => notified++);
    await sleep(15_000 - (Date.now() % 15_000) + 200);
    expect(store.handle.value.state).toBe(before.state);
    expect(store.handle.value).toBe(before);
    expect(notified).toBe(0);
    stop();
    close();
  }, 25_000);

  test("a closed store folds at no expiry", async () => {
    const r = relay(0);
    const { store, close } = await opened(r);
    const permission = { tool: "Bash", command: "ls", cwd: "/", nonce: "n".repeat(22), expiresAt: Date.now() + 300, canAllow: true };
    r.say({ _tag: "Message", message: { ...msg(1), pk: "pk-atlas", kind: "ask", permission } as Message, row: null });
    await sleep(40);
    const before = store.handle.value.state;
    close();
    let notified = 0;
    const stop = store.subscribe(() => notified++);
    await sleep(500);
    expect(notified).toBe(0);
    expect(store.handle.value.state).toBe(before);
    stop();
  });
});

describe("synced: what the page shows is what this connection knows", () => {
  test("only after the backlog is folded in and the members were read again, on every connection", async () => {
    let hold: Promise<void> | null = null;
    let list = [person("atlas", "pk-atlas")];
    const r = relay(1, { answers: { members: async () => (await hold, list) } });
    const { store, close } = await opened(r);
    const synced = () => store.handle.value.synced;
    r.say({ _tag: "Open" });
    r.say({ _tag: "Message", message: msg(1), row: null });
    expect(synced()).toBe(false);
    r.say({ _tag: "Synced", head: 0 });
    expect(synced()).toBe(false);
    await until(synced);
    expect(store.handle.value.messages.at(-1)?.seq).toBe(1);

    r.say({ _tag: "Down" });
    expect(synced()).toBe(false);
    let go = () => {};
    hold = new Promise((done) => (go = done));
    list = [person("atlas", "pk-other")];
    r.say({ _tag: "Open" });
    r.say({ _tag: "Synced", head: 0 });
    await sleep(60);
    expect(store.handle.value.connection).toBe("live");
    expect(synced()).toBe(false);
    go();
    await until(synced);
    expect(store.handle.value.roster[0]?.pk).toBe("pk-other");
    close();
  });

  test("a backlog that comes in pages waits for the members too, read again after the last page", async () => {
    let hold: Promise<void> | null = null;
    let list = [person("atlas", "pk-atlas")];
    const r = relay(1, { answers: { members: async () => (await hold, list) } });
    const { store, close } = await opened(r);
    const synced = () => store.handle.value.synced;
    r.say({ _tag: "Open" });
    r.say({ _tag: "Synced", head: 0 });
    await until(synced);

    r.say({ _tag: "Down" });
    let go = () => {};
    hold = new Promise((done) => (go = done));
    list = [person("atlas", "pk-other")];
    r.say({ _tag: "Open", kind: "reconnect" });
    r.say({ _tag: "Open", kind: "page" });
    r.say({ _tag: "Roster" });
    r.say({ _tag: "Synced", head: 0 });
    await sleep(60);
    expect(store.handle.value).toMatchObject({ connection: "live", rosterIn: true, synced: false });
    expect(store.handle.value.roster[0]?.pk).toBe("pk-atlas");
    go();
    await until(synced);
    expect(store.handle.value.roster[0]?.pk).toBe("pk-other");
    close();
  });
});

describe("the daily checkpoint signal", () => {
  const boss = { ...person("boss", "pk-owner"), owner: true, kind: "human" } as Member;
  const agent = (name: string): Member => ({ ...person(name, `pk-${name}`), kind: "agent" }) as Member;
  const by = (seq: number, ev: Message["ev"]): Message => ({ ...msg(seq), from: "boss", pk: "pk-owner", kind: "event", ev }) as Message;
  const occurrence = "2026-11-16T18:00";
  const asked = (r: ReturnType<typeof relay>) => r.called("send").map((c) => (c.args[1] as { ev?: unknown }).ev);
  const askedSoon = async (r: ReturnType<typeof relay>) => {
    for (let i = 0; i < 40 && !asked(r).length; i++) await sleep(50);
    return asked(r);
  };

  test("after a reconnect it waits for the backlog through the announced head, then asks from the new board", async () => {
    const r = relay(2);
    r.setRoster([boss, agent("atlas"), agent("bolt")]);
    const { store, close } = await opened(r);
    r.say({ _tag: "Open" });
    r.say({ _tag: "Message", message: by(1, { op: "task.add", title: "Cached work", owner: "atlas" }), row: null });
    r.say({ _tag: "Message", message: msg(2), row: null });
    r.say({ _tag: "Synced", head: 0 });
    await until(() => store.handle.value.caughtUp);
    r.say({ _tag: "Down" });
    r.say({ _tag: "Open" });
    r.say({ _tag: "Checkpoint", occurrence, due: Date.now() });
    await sleep(100);
    r.say({ _tag: "Message", message: by(3, { op: "task.add", title: "New work", owner: "bolt" }), row: null });
    r.say({ _tag: "Message", message: by(4, { op: "task.update", task: 1, owner: "bolt" }), row: null });
    await sleep(PRESENCE_SETTLE_MS + 100);
    expect(asked(r)).toEqual([]);
    r.say({ _tag: "Synced", head: 0 });
    expect(await askedSoon(r)).toEqual([{ op: "checkpoint.ask", asks: [], unreachable: ["bolt"], occurrence }]);
    close();
  }, 10_000);

  test("with nothing cached, a signal ahead of the first backlog is answered once the board is in, never from the empty one", async () => {
    const r = relay(1);
    r.setRoster([boss, agent("atlas")]);
    const { close } = await opened(r);
    r.say({ _tag: "Open" });
    r.say({ _tag: "Checkpoint", occurrence, due: Date.now() });
    await sleep(PRESENCE_SETTLE_MS + 100);
    expect(asked(r)).toEqual([]);
    r.say({ _tag: "Message", message: by(1, { op: "task.add", title: "Work", owner: "atlas" }), row: null });
    r.say({ _tag: "Synced", head: 0 });
    expect(await askedSoon(r)).toEqual([{ op: "checkpoint.ask", asks: [], unreachable: ["atlas"], occurrence }]);
    close();
  }, 10_000);

  test("a signal whose time has passed by the time the board is in is dropped", async () => {
    const r = relay(1);
    r.setRoster([boss, agent("atlas")]);
    const { close } = await opened(r);
    r.say({ _tag: "Open" });
    r.say({ _tag: "Checkpoint", occurrence, due: Date.now() - 5 * 60_000 });
    r.say({ _tag: "Message", message: by(1, { op: "task.add", title: "Work", owner: "atlas" }), row: null });
    r.say({ _tag: "Synced", head: 0 });
    await sleep(PRESENCE_SETTLE_MS + 300);
    expect(asked(r)).toEqual([]);
    close();
  }, 10_000);
});
