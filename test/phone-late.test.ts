import { describe, expect, test } from "bun:test";
import { READ_FLOOR } from "@kiwi/app/read-floor.ts";
import type { CachedRow } from "@kiwi/core/cache-row.ts";
import type { Message } from "@kiwi/core/protocol.ts";

import type { ChannelIdentityView } from "../desktop/src/bridge.ts";
import type { Keyring } from "../desktop/src/keyring.ts";
import { drop, lateFrom, lock, NONE_LATE, open, read, settle, type Late } from "../ios/engine/late.ts";
import { Room, type Held } from "../ios/engine/room.ts";
import type { RoomView } from "../ios/engine/wire.ts";

const wait = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

const seats = [
  { name: "me", pk: "pk", owner: true, at: 0, active: true, kind: "human" },
  { name: "ana", pk: "pk-ana", owner: false, at: 0, active: true, kind: "human" },
  { name: "bot", pk: "pk-bot", owner: false, at: 0, active: true, kind: "agent", role: "lead" },
];
const said = (seq: number, from: string, more: Partial<Message> = {}): Message =>
  ({ v: 1, id: `m${seq}`, seq, ts: seq, rts: seq, from, pk: seats.find((s) => s.name === from)?.pk, sig: "", sigOk: true, kind: "msg", body: `line ${seq}`, ...more }) as Message;
const rowOf = (seq: number): CachedRow => ({ seq, e: 0, iv: "", ct: "" });

interface Relay {
  head: number;
  note?: Record<string, number>;
}

function phoneOn(relay: Relay) {
  const readable = new Map<number, Message>();
  const views: RoomView[] = [];
  let on: (ev: unknown) => void = () => {};
  const follows: number[] = [];
  let record: Late | null = null;
  let told = 0;
  const keyring = {
    call: async (_code: string, op: string): Promise<unknown> => {
      if (op === "head") return relay.head;
      if (op === "members") return seats;
      if (op === "syncMarks") return relay.note ?? {};
      return null;
    },
    openRows: async (_code: string, rows: CachedRow[]) => rows.map((r) => readable.get(r.seq) ?? { seq: r.seq, unread: true, later: true }),
    openKept: async (_code: string, sealed: unknown) => (sealed === DAMAGED ? null : JSON.parse(String(sealed))),
    keep: async (_code: string, state: unknown) => JSON.stringify(state),
    follow: (_code: string, since: number, next: (ev: unknown) => void): (() => void) => {
      follows.push(since);
      on = next;
      return () => {};
    },
    presence: async () => null,
  } as unknown as Keyring;
  const seat = { code: "code", label: "me", idName: "me", name: "general", pk: "pk", access: { ownerPk: "pk" } } as unknown as ChannelIdentityView;
  const start = async (kept?: unknown, late?: unknown) => {
    const room = new Room(keyring, seat, {
      emit: (view) => void views.push(view),
      lost: () => {},
      person: () => null,
      log: () => {},
      devices: () => {},
      late: (now) => {
        told++;
        record = JSON.parse(JSON.stringify(now));
      },
    });
    await room.start(kept, late);
    on({ _tag: "Open" });
    return room;
  };
  const hears = (...log: Message[]) => {
    for (const message of log) {
      readable.set(message.seq, message);
      on({ _tag: "Message", message, row: rowOf(message.seq) });
    }
  };
  return {
    start,
    follows,
    hears,
    locks: (...seqs: number[]) => seqs.forEach((seq) => on({ _tag: "Unread", seq, row: rowOf(seq), later: true })),
    unlocks: (...log: Message[]) => log.forEach((m) => readable.set(m.seq, m)),
    record: async () => {
      await wait(90);
      return record;
    },
    told: () => told,
    place: (key: string) => views.at(-1)?.places.find((p) => p.key === key),
    synced: () => on({ _tag: "Synced", head: relay.head }),
    late: async () => {
      await wait(90);
      return (views.at(-1)?.places ?? []).filter((p) => p.late).map((p) => p.key);
    },
  };
}

const DAMAGED = "damaged";
const KNOWN = NONE_LATE;

const kept = async (room: Room): Promise<Held> => {
  const held = await room.held();
  if (!held) throw new Error("nothing was kept");
  return held;
};

describe("a message that opens late is unread on the phone until its place is read (#3825)", () => {
  test("one that opens live marks its place, and only reading that place takes it away", async () => {
    const p = phoneOn({ head: 1 });
    const room = await p.start();
    p.hears(said(1, "ana"));
    p.locks(2);
    p.hears(said(3, "ana"));
    expect(await p.late()).toEqual([]);
    p.unlocks(said(2, "ana"));
    p.hears(said(4, "bot"));
    expect(await p.late()).toEqual(["main"]);
    room.read("dm:bot~me");
    expect(await p.late()).toEqual(["main"]);
    room.read("main");
    expect(await p.late()).toEqual([]);
    room.stop();
  });

  test("it marks the place it was said in, also under your own newer line", async () => {
    const p = phoneOn({ head: 1 });
    const room = await p.start();
    p.hears(said(1, "ana"));
    p.locks(2);
    p.hears(said(3, "me", { to: ["bot"], dm: true }));
    p.unlocks(said(2, "bot", { to: ["me"], dm: true }));
    p.hears(said(4, "me", { to: ["bot"], dm: true }));
    expect(await p.late()).toEqual(["dm:bot~me"]);
    room.stop();
  });

  test("one from a person marks the conversation with them, which has a row in the list, and not your channel", async () => {
    const p = phoneOn({ head: 1 });
    const room = await p.start();
    p.hears(said(1, "ana", { to: ["me"], dm: true }));
    p.locks(2);
    p.hears(said(3, "me", { to: ["ana"], dm: true }));
    expect(await p.late()).toEqual([]);
    p.unlocks(said(2, "ana", { to: ["me"], dm: true }));
    p.hears(said(4, "me", { to: ["ana"], dm: true }));
    expect(await p.late()).toEqual(["dm:ana~me"]);
    expect(p.place("dm:ana~me")).toMatchObject({ to: { person: true }, shut: null });
    room.read("main");
    expect(await p.late()).toEqual(["dm:ana~me"]);
    room.read("dm:ana~me");
    expect(await p.late()).toEqual([]);
    room.stop();
  });

  test("your own, a deleted one and an event count for nothing", async () => {
    const p = phoneOn({ head: 1 });
    const room = await p.start();
    p.hears(said(1, "ana"));
    p.locks(2, 3, 4);
    p.unlocks(said(2, "me"), said(3, "ana"), said(4, "ana", { kind: "event", body: "", ev: { op: "react", seq: 1, emoji: "👍" } }));
    p.hears(said(5, "ana", { kind: "event", body: "", ev: { op: "msg.delete", seq: 3 } }));
    expect(await p.late()).toEqual([]);
    room.stop();
  });

  test("a message that opens after the place was read, before the phone showed it, stays unread", async () => {
    const p = phoneOn({ head: 1 });
    const room = await p.start();
    p.hears(said(1, "ana"));
    p.locks(2);
    expect(await p.late()).toEqual([]);
    p.hears(said(2, "ana"));
    room.read("main");
    expect(await p.late()).toEqual(["main"]);
    room.stop();
  });

  test("the record outlives a start without kept history, and once read it stays read", async () => {
    const p = phoneOn({ head: 3 });
    const room = await p.start(null, KNOWN);
    p.hears(said(1, "ana"));
    p.locks(2);
    p.hears(said(3, "ana"));
    const locked = await p.record();
    p.hears(said(2, "ana"));
    const opened = await p.record();
    room.read("main");
    const done = await p.record();
    room.stop();
    expect([locked, opened, done]).toEqual([
      { after: 0, locked: [2], opened: [] },
      { after: 0, locked: [], opened: [2] },
      { after: 0, locked: [], opened: [] },
    ]);

    const orders: [string, unknown, string[]][] = [
      ["the key came while the app was closed", locked, ["main"]],
      ["the key came before", opened, ["main"]],
      ["it was read", done, []],
    ];
    for (const [order, late, places] of orders) {
      const again = await p.start(null, late);
      p.hears(said(1, "ana"), said(2, "ana"), said(3, "ana"));
      expect([order, await p.late()]).toEqual([order, places]);
      again.stop();
    }

    const q = phoneOn({ head: 3 });
    const waits = await q.start(null, locked);
    q.hears(said(1, "ana"));
    q.locks(2);
    q.hears(said(3, "ana"));
    expect(await q.late()).toEqual([]);
    q.hears(said(2, "ana"));
    expect(await q.late()).toEqual(["main"]);
    waits.stop();
  });

  test("beside kept history the record decides, also when that history is older or doesn't open", async () => {
    const p = phoneOn({ head: 3 });
    const room = await p.start(null, KNOWN);
    p.hears(said(1, "ana"));
    p.locks(2);
    p.hears(said(3, "ana"));
    const held = await kept(room);
    p.hears(said(2, "ana"));
    const opened = await p.record();
    room.read("main");
    const done = await p.record();
    room.stop();

    const after = await p.start(held, done);
    expect(await p.late()).toEqual([]);
    after.stop();
    const damaged = await p.start({ ...held, resume: DAMAGED }, opened);
    p.hears(said(1, "ana"), said(2, "ana"), said(3, "ana"));
    expect(await p.late()).toEqual(["main"]);
    damaged.stop();
  });

  test("without a record, history that doesn't open is a first load", async () => {
    const p = phoneOn({ head: 3 });
    const room = await p.start({ resume: DAMAGED, rows: [] });
    p.hears(said(1, "ana"));
    p.locks(2);
    p.hears(said(3, "ana"), said(2, "ana"));
    expect(await p.late()).toEqual([]);
    expect(await p.record()).toEqual({ after: 3, locked: [], opened: [] });
    room.stop();
  });

  test("the record is given out once per change, and not before the channel's number is known", async () => {
    const relay = { head: 3 };
    const p = phoneOn(relay);
    const room = await p.start();
    expect(await p.record()).toEqual({ after: 3, locked: [], opened: [] });
    p.hears(said(1, "ana"), said(2, "ana"), said(3, "ana"));
    await p.record();
    expect(p.told()).toBe(1);
    p.locks(4, 5, 6);
    expect((await p.record())?.locked).toEqual([4, 5, 6]);
    expect(p.told()).toBe(2);
    const last = await p.record();
    room.stop();
    const again = await p.start(null, last);
    await p.record();
    expect(p.told()).toBe(2);
    again.stop();
  });

  test("beside history kept by an older version only what is still locked counts once it opens", async () => {
    const p = phoneOn({ head: 4 });
    const room = await p.start(null, KNOWN);
    p.hears(said(1, "ana"));
    p.locks(2, 3);
    p.hears(said(4, "ana"));
    const held = await kept(room);
    p.hears(said(2, "ana"));
    expect(await p.late()).toEqual(["main"]);
    room.read("main");
    expect(await p.late()).toEqual([]);
    room.stop();

    const next = await p.start(held);
    expect(await p.late()).toEqual([]);
    expect(await p.record()).toEqual({ after: 0, locked: [3], opened: [] });
    p.hears(said(3, "ana"));
    expect(await p.late()).toEqual(["main"]);
    next.stop();
  });

  test("it is remembered when the channel is loaded anew", async () => {
    const relay = { head: 3 };
    const p = phoneOn(relay);
    const room = await p.start(null, KNOWN);
    p.hears(said(1, "ana"));
    p.hears(said(2, "ana"));
    p.locks(3);
    const held = await kept(room);
    const locked = await p.record();
    room.stop();
    relay.head = 402;
    const next = await p.start({ ...held, resume: JSON.stringify({ ...JSON.parse(String(held.resume)), last: 1 }), rows: [rowOf(1)] }, locked);
    expect(p.follows.at(-1)).toBe(2);
    p.hears(said(3, "ana"));
    expect(await p.late()).toEqual(["main"]);
    next.stop();
  });

  test("what was locked when the phone first loaded the channel doesn't count, what comes later does", async () => {
    const p = phoneOn({ head: 3 });
    const room = await p.start();
    p.hears(said(1, "ana"));
    p.locks(2);
    p.hears(said(3, "ana"));
    p.synced();
    p.hears(said(2, "ana"));
    expect(await p.late()).toEqual([]);
    p.locks(4);
    p.hears(said(5, "ana"), said(4, "ana"));
    expect(await p.late()).toEqual(["main"]);
    room.stop();
  });

  test("“Mark all as read” on another device clears it up to its number", async () => {
    const relay: Relay = { head: 1 };
    const p = phoneOn(relay);
    const room = await p.start();
    p.hears(said(1, "ana"));
    p.locks(2, 5);
    p.hears(said(3, "ana"), said(2, "ana"), said(6, "ana"), said(5, "ana"));
    expect(await p.late()).toEqual(["main"]);
    relay.note = { main: 6, [READ_FLOOR]: 4 };
    expect(await room.marks({ main: 6 }, false)).toEqual({ main: 6 });
    expect(await p.late()).toEqual(["main"]);
    relay.note = { main: 6, [READ_FLOOR]: 5 };
    await room.marks({ main: 6 }, false);
    expect(await p.late()).toEqual([]);
    room.stop();
  });

  test("a mark for the place itself, from another device, doesn't clear it", async () => {
    const p = phoneOn({ head: 1, note: { main: 9 } });
    const room = await p.start();
    p.hears(said(1, "ana"));
    p.locks(2);
    p.hears(said(3, "ana"), said(2, "ana"));
    await p.late();
    await room.marks({ main: 1 }, false);
    expect(await p.late()).toEqual(["main"]);
    room.stop();
  });
});

describe("what the phone remembers of locked messages", () => {
  test("anything unreadable is as if nothing was kept", () => {
    const bad = [null, 3, "x", {}, { after: -1, locked: [], opened: [] }, { after: 0, locked: [1.5], opened: [] }, { after: 0, locked: [], opened: "2" }];
    expect(bad.map(lateFrom)).toEqual(bad.map(() => null));
    const good = { after: 1, locked: [4], opened: [2] };
    expect(lateFrom(JSON.parse(JSON.stringify(good)))).toEqual(good);
  });

  test("nothing new keeps the same record, so nothing is saved again", () => {
    const late = open(lock(NONE_LATE, [3, 5]), [3]);
    expect(late).toEqual({ after: 0, locked: [5], opened: [3] });
    expect(lock(late, [5])).toBe(late);
    expect(open(late, [9])).toBe(late);
    expect(read(late, new Set([5]))).toBe(late);
    expect(drop(late, 2)).toBe(late);
    expect(settle(late, 0)).toBe(late);
  });
});
