import { beforeAll, describe, expect, test } from "bun:test";

import { openKept, openRows, packEnvelope, packKept, type CachedRow } from "@kiwi/core/cache-row.ts";
import { Unreachable } from "@kiwi/core/client/errors.ts";
import { received } from "@kiwi/core/client/history.ts";
import { RelayError } from "@kiwi/core/client/relay-errors.ts";
import { BASE_WIRE_VERSION } from "@kiwi/core/base-wire.ts";
import { newChannelKey, seal } from "@kiwi/core/crypto.ts";
import { generateIdentity, sign, verify, type Identity } from "@kiwi/core/identity.ts";
import type { Member } from "@kiwi/core/membership.ts";
import type { Event, Message } from "@kiwi/core/protocol.ts";
import { fold, type ChannelState, type FoldBase, type Roster } from "@kiwi/core/state.ts";

import type { ChannelIdentityView } from "../desktop/src/bridge.ts";
import type { Keyring } from "../desktop/src/keyring.ts";
import { Moves } from "../ios/engine/moves.ts";
import { Room, type Held } from "../ios/engine/room.ts";
import type { RoomView } from "../ios/engine/wire.ts";

const wait = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

function roomOn(head: number, offlineTries: number) {
  const seen = { heads: 0, follows: 0, views: [] as RoomView[] };
  let offline = offlineTries;
  const keyring = {
    call: async (_code: string, op: string): Promise<unknown> => {
      if (op === "head") {
        seen.heads += 1;
        if (offline > 0) {
          offline -= 1;
          throw new Error("the relay can't be reached");
        }
        return head;
      }
      if (op === "members") return [];
      return null;
    },
    follow: (): (() => void) => {
      seen.follows += 1;
      return () => {};
    },
  } as unknown as Keyring;
  const seat = { code: "code", label: "me", name: "general", pk: "pk", access: {} } as unknown as ChannelIdentityView;
  const room = new Room(keyring, seat, {
    emit: (view) => void seen.views.push(view),
    lost: () => {},
    person: () => null,
    log: () => {},
    devices: () => {},
  });
  return { room, seen };
}

describe("a phone room connects whatever the network did first (T948)", () => {
  test("offline at start, it tries again and follows the channel", async () => {
    const { room, seen } = roomOn(10, 1);
    await room.start();
    expect(seen.follows).toBe(0);
    await wait(700);
    expect(seen.heads).toBe(2);
    expect(seen.follows).toBe(1);
    room.stop();
  });

  test("coming back to the app tries at once", async () => {
    const { room, seen } = roomOn(10, 1);
    await room.start();
    room.nudge();
    await wait(50);
    expect(seen.follows).toBe(1);
    room.stop();
  });

  test("a stopped room stops trying", async () => {
    const { room, seen } = roomOn(10, 1);
    await room.start();
    room.stop();
    await wait(700);
    expect(seen.heads).toBe(1);
    expect(seen.follows).toBe(0);
  });

  test("a room that loaded only the channel's tail doesn't claim its start", async () => {
    const short = roomOn(10, 0);
    await short.room.start();
    await wait(100);
    expect(short.seen.views.at(-1)?.whole).toBe(true);
    short.room.stop();
    const long = roomOn(5_000, 0);
    await long.room.start();
    await wait(100);
    expect(long.seen.views.at(-1)?.whole).toBe(false);
    long.room.stop();
  });
});

describe("a phone room sends into a named room (#437)", () => {
  test("a send from room:<id> carries the room, and one for a room it can't see is refused", async () => {
    const sent: { body: string; opts: Record<string, unknown> }[] = [];
    let hear: (ev: unknown) => void = () => {};
    const me = { name: "me", pk: "pk", owner: true, at: 0, active: true, kind: "human" };
    const keyring = {
      call: async (_code: string, op: string, ...args: unknown[]): Promise<unknown> => {
        if (op === "head") return 1;
        if (op === "members") return [me];
        if (op === "send") {
          sent.push({ body: args[0] as string, opts: args[1] as Record<string, unknown> });
          return 2;
        }
        return null;
      },
      follow: (_code: string, _since: number, on: (ev: unknown) => void): (() => void) => {
        hear = on;
        return () => {};
      },
      presence: async () => null,
    } as unknown as Keyring;
    const seat = { code: "code", label: "me", idName: "me", name: "general", pk: "pk", access: { ownerPk: "pk" } } as unknown as ChannelIdentityView;
    const room = new Room(keyring, seat, { emit: () => {}, lost: () => {}, person: () => null, log: () => {}, devices: () => {} });
    await room.start();
    hear({
      _tag: "Message",
      message: { v: 1, id: "c", seq: 1, ts: 1, rts: 1, from: "me", pk: "pk", sig: "", sigOk: true, kind: "event", body: "", ev: { op: "room.create", id: "design01", name: "design" } },
    });
    await wait(100);
    expect(await room.send("mockups?", null, [], "room:design01")).toBe(2);
    expect(sent[0]?.opts).toMatchObject({ kind: "msg", room: "design01" });
    await expect(room.send("hi", null, [], "room:nope0001")).rejects.toThrow("that room isn't open to you");
    room.stop();
  });
});

describe("a phone writes to a person in the room for the two of them (#3756)", () => {
  const seats = [
    { name: "me", pk: "pk", owner: true, at: 0, active: true, kind: "human" },
    { name: "ana", pk: "pk-ana", xpk: "x-ana", owner: false, at: 0, active: true, kind: "human" },
    { name: "bot", pk: "pk-bot", owner: false, at: 0, active: true, kind: "agent" },
  ];
  const members = [
    { name: "me", pk: "pk" },
    { name: "ana", pk: "pk-ana" },
  ];
  const said = (seq: number, from: string, body: string, more: Partial<Message> = {}): Message =>
    ({ v: 1, id: `m${seq}`, seq, ts: seq, rts: seq, from, pk: seats.find((s) => s.name === from)!.pk, sig: "", sigOk: true, kind: "msg", body, ...more }) as Message;
  const older = said(1, "ana", "can **you** come?", { to: ["me"], dm: true });
  const made = said(2, "ana", "", { kind: "event", ev: { op: "room.create", id: "dm000001", name: "", members, dm: true } });
  const inside = said(3, "ana", "just for you", { room: "dm000001" });
  const row: CachedRow = { seq: 2, e: 0, iv: "", ct: "" };

  interface Phoned {
    head?: number;
    roster?: () => unknown[];
    snapshot?: () => unknown;
    opens?: (rows: CachedRow[]) => unknown[] | Promise<unknown[]>;
    openKept?: () => Promise<unknown>;
    keep?: (code: string, state: unknown) => Promise<unknown>;
    makeDm?: () => Promise<string>;
  }

  async function phone(o: Phoned = {}, kept?: unknown) {
    const follows: number[] = [];
    const views: RoomView[] = [];
    const asked: unknown[] = [];
    const sent: [string, Record<string, unknown>][] = [];
    let on: (ev: unknown) => void = () => {};
    const keyring = {
      call: async (_code: string, op: string, ...args: unknown[]): Promise<unknown> => {
        if (op === "head") return o.head ?? 3;
        if (op === "members") return o.roster?.() ?? seats;
        if (op === "makeDm") {
          asked.push(args[0]);
          return (o.makeDm ?? (async () => "dm000009"))();
        }
        if (op === "snapshot") return o.snapshot?.() ?? null;
        if (op === "send") return sent.push([args[0] as string, args[1] as Record<string, unknown>]);
        return null;
      },
      openRows: async (_code: string, rows: CachedRow[]) => o.opens?.(rows) ?? [],
      openKept: o.openKept,
      keep: o.keep,
      follow: (_code: string, since: number, next: (ev: unknown) => void): (() => void) => {
        follows.push(since);
        on = next;
        return () => {};
      },
      presence: async () => null,
    } as unknown as Keyring;
    const seat = { code: "code", label: "me", idName: "me", name: "general", pk: "pk", access: { ownerPk: "pk" } } as unknown as ChannelIdentityView;
    const room = new Room(keyring, seat, { emit: (view) => void views.push(view), lost: () => {}, person: () => null, log: () => {}, devices: () => {} });
    await room.start(kept);
    on({ _tag: "Open" });
    return {
      room,
      follows,
      views,
      asked,
      sent,
      hears: (...log: Message[]) => log.forEach((message) => on({ _tag: "Message", message, row: null })),
      tells: (ev: unknown) => on(ev),
    };
  }
  const UNSURE = "doesn't know yet if you and ana have a conversation of your own, so nothing was sent";
  const UNMADE = "The conversation with ana couldn't be started, so nothing was sent.";
  const toAna = (room: Room, re: number | null = null) => room.send("yes", re, [], "dm:ana~me");

  test("a line goes into the room, also when the room only just arrived", async () => {
    const { room, sent, hears, tells } = await phone();
    await wait(100);
    hears(older, made);
    tells({ _tag: "Synced", head: 3 });
    await toAna(room);
    expect(sent).toEqual([["yes", { kind: "msg", room: "dm000001", wake: ["pk-ana"] }]]);
    room.stop();
  });

  test("an answer to a line of the room keeps its link, an older line is quoted above it", async () => {
    const { room, sent, hears } = await phone();
    hears(older, made, inside);
    await wait(100);
    await toAna(room, 3);
    await toAna(room, 1);
    expect(sent.map(([body, o]) => [body, o.room, o.re])).toEqual([
      ["yes", "dm000001", [3]],
      ["> `can you come?`\n\nyes", "dm000001", undefined],
    ]);
    room.stop();
  });

  test("with no room the phone makes it, and the first line goes in; to an agent it stays open", async () => {
    const { room, asked, sent, hears, tells } = await phone();
    hears(older);
    tells({ _tag: "Synced", head: 3 });
    await wait(100);
    await toAna(room, 1);
    await room.send("yes", null, [], "dm:bot~me");
    expect(asked).toEqual([{ name: "ana", pk: "pk-ana", xpk: "x-ana" }]);
    expect(sent.map(([body, o]) => [body, o.room, o.re, o.to, o.dm])).toEqual([
      ["> `can you come?`\n\nyes", "dm000009", undefined, undefined, undefined],
      ["yes", undefined, undefined, ["bot"], true],
    ]);
    expect(sent.map(([, o]) => o.wake)).toEqual([["pk-ana"], []]);
    room.stop();
  });

  test("when the room can't be made, nothing is sent and the phone says why", async () => {
    const change = (more: object) => seats.map((s) => (s.name === "ana" ? { ...s, ...more } : s));
    const cases: [Parameters<typeof phone>[0], string][] = [
      [{ makeDm: () => Promise.reject(new RelayError(429, "too many messages, slow down")) }, `${UNMADE} (too many messages, slow down)`],
      [{ makeDm: () => Promise.reject(new Unreachable({ cause: new Error("offline") })) }, `${UNMADE} (offline)`],
      [{ roster: () => change({ xpk: undefined }) }, "ana's app is too old"],
      [{ roster: () => change({ active: false }) }, "ana isn't in the channel any more"],
      [{ roster: () => [...seats, { ...seats[1], pk: "pk-other", active: false }] }, "More than one member here has been called ana"],
    ];
    for (const [o, why] of cases) {
      const { room, sent, hears, tells } = await phone(o);
      hears(older);
      tells({ _tag: "Synced", head: 3 });
      await wait(100);
      await expect(toAna(room)).rejects.toThrow(why);
      expect(sent).toEqual([]);
      room.stop();
    }
  });

  test("every try of a line has the same send id, and a line that arrived isn't sent again", async () => {
    const { room, sent, views, hears, tells } = await phone({ head: 2 });
    const line = { id: "0b7e4f3a-6a55-4c0f-9a53-6f6f0a2f7c11", at: Date.now(), to: { pk: "pk-ana", person: true } };
    hears(older, made);
    tells({ _tag: "Synced", head: 2 });
    await wait(100);
    expect(views.at(-1)!.places.find((p) => p.key === "dm:ana~me")?.to).toEqual(line.to);
    for (let press = 0; press < 2; press++) await room.send("yes", null, [], "dm:ana~me", line);
    await room.send("hi all", null, [], "main", line);
    expect(sent.map(([, o]) => [o.id, o.cid])).toEqual([
      [line.id, line.id],
      [line.id, line.id],
      [line.id, line.id],
    ]);
    hears(said(3, "me", "yes", { id: line.id, room: "dm000001" }), said(4, "ana", "good", { id: "their-own", room: "dm000001" }));
    expect(await room.send("yes", null, [], "dm:ana~me", line)).toBe(3);
    expect(sent.length).toBe(3);
    room.open("dm:ana~me");
    expect(views.at(-1)!.messages.map((m) => m.line)).toEqual([null, line.id, null]);
    room.stop();
  });

  test("a kept line goes only to the person it was written to", async () => {
    const line = (pk: string, person = true) => ({ id: "0b7e4f3a-6a55-4c0f-9a53-6f6f0a2f7c11", at: Date.now(), to: { pk, person } });
    const github = (handle: string) => ({ sponsor: { user: `github:${handle}`, handle: "ana" } });
    const ana = { ...seats[1]!, ...github("ana") };
    const say = (room: Room, to: ReturnType<typeof line>) => room.send("yes", null, [], "dm:ana~me", to);
    const other = "More than one member here has been called ana";
    const cases: [string, unknown[], string | null][] = [
      ["the same seat", [ana], null],
      [
        "the same person on another device",
        [
          { ...ana, active: false },
          { ...ana, pk: "pk-ana-2" },
        ],
        null,
      ],
      [
        "somebody else has the name",
        [
          { ...ana, active: false },
          { ...seats[1], ...github("eve"), pk: "pk-eve" },
        ],
        other,
      ],
      [
        "an agent has the name",
        [
          { ...ana, active: false },
          { ...seats[2], name: "ana" },
        ],
        other,
      ],
      ["they left, and the room for two is known", [{ ...ana, active: false }], null],
      ["the members' list doesn't name them", [], UNSURE],
    ];
    for (const [what, named, why] of cases) {
      const { room, sent, hears, tells } = await phone({ head: 2, roster: () => [seats[0], seats[2], ...named] });
      hears(older, made);
      tells({ _tag: "Synced", head: 2 });
      await wait(100);
      const went = await say(room, line("pk-ana")).then(
        () => null,
        (e: Error) => e.message,
      );
      expect([what, went === null ? null : went.includes(why ?? "nothing") ? why : went]).toEqual([what, why]);
      expect([what, sent.length]).toEqual([what, why === null ? 1 : 0]);
      room.stop();
    }
  });

  test("a name that changes hands while the room is being made holds the line", async () => {
    let roster: unknown[] = seats;
    let changes = (): void => {};
    const makeDm = async () => (changes(), await wait(20), "dm000009");
    const { room, asked, sent, hears, tells } = await phone({ roster: () => roster, makeDm });
    hears(older);
    tells({ _tag: "Synced", head: 3 });
    await wait(100);
    changes = () => {
      roster = [seats[0], { ...seats[1], active: false }, { ...seats[1], pk: "pk-eve", xpk: "x-eve" }];
      tells({ _tag: "Roster" });
    };
    const line = { id: "0b7e4f3a-6a55-4c0f-9a53-6f6f0a2f7c11", at: Date.now(), to: { pk: "pk-ana", person: true } };
    await expect(room.send("yes", null, [], "dm:ana~me", line)).rejects.toThrow("More than one member here has been called ana");
    expect([asked.length, sent]).toEqual([1, []]);
    room.stop();
  });

  test("a kept answer goes only to the person who asked", async () => {
    const line = (pk: string) => ({ id: "0b7e4f3a-6a55-4c0f-9a53-6f6f0a2f7c11", at: Date.now(), to: { pk, person: true } });
    const github = (handle: string) => ({ sponsor: { user: `github:${handle}`, handle: "ana" } });
    const eve = { ...seats[1]!, ...github("eve"), pk: "pk-eve" };
    const { room, sent, hears, tells } = await phone({ head: 1, roster: () => [seats[0], { ...seats[1], ...github("ana"), active: false }, eve] });
    hears(said(1, "ana", "at ten?", { kind: "ask", to: ["me"], dm: true }));
    tells({ _tag: "Synced", head: 1 });
    await wait(100);
    await expect(room.answer(1, "yes", true, [], line("pk-ana"))).rejects.toThrow("More than one member here has been called ana");
    expect(sent).toEqual([]);
    await room.answer(1, "yes", true, [], line("pk-eve"));
    expect(sent.map(([, o]) => [o.to, o.re, o.cid])).toEqual([[["ana"], [1], line("").id]]);
    room.stop();
  });

  test("a line for an agent doesn't go to a person who took the name, and one without a known person waits", async () => {
    const { room, sent, hears, tells } = await phone({ head: 2 });
    const line = { id: "0b7e4f3a-6a55-4c0f-9a53-6f6f0a2f7c11", at: Date.now() };
    hears(older, made);
    tells({ _tag: "Synced", head: 2 });
    await wait(100);
    await expect(room.send("yes", null, [], "dm:ana~me", { ...line, to: { pk: "pk-old-bot", person: false } })).rejects.toThrow("More than one member");
    await expect(room.send("yes", null, [], "dm:ana~me", { ...line, to: null })).rejects.toThrow(UNSURE);
    await expect(room.send("yes", null, [], "dm:ana~me", line)).rejects.toThrow(UNSURE);
    expect(sent).toEqual([]);
    await room.send("yes", null, [], "dm:bot~me", { ...line, to: { pk: "pk-bot", person: false } });
    expect(sent.length).toBe(1);
    room.stop();
  });

  test("an old line waits until the channel is loaded, because the relay may have forgotten its send id", async () => {
    const { room, sent, hears, tells } = await phone({ head: 2 });
    const line = { id: "0b7e4f3a-6a55-4c0f-9a53-6f6f0a2f7c11", at: Date.now() - 2 * 3_600_000 };
    hears(older);
    await wait(100);
    await expect(room.send("hi all", null, [], "main", line)).rejects.toThrow("still loading");
    expect(sent).toEqual([]);
    hears(said(2, "me", "hi all", { id: line.id }));
    tells({ _tag: "Synced", head: 2 });
    expect(await room.send("hi all", null, [], "main", line)).toBe(2);
    expect(sent).toEqual([]);
    room.stop();
  });

  test("two rooms made at the same moment are one conversation: lines of both are shown, new ones go into the older room", async () => {
    const { room, asked, sent, views, hears, tells } = await phone({ head: 5 });
    const twin = said(3, "me", "", { kind: "event", ev: { op: "room.create", id: "dm000002", name: "", members, dm: true } });
    hears(older, made, twin, said(4, "ana", "from the first", { room: "dm000001" }), said(5, "me", "from the second", { room: "dm000002" }));
    tells({ _tag: "Synced", head: 5 });
    room.open("dm:ana~me");
    await wait(100);
    const seen = views.at(-1)!;
    expect(seen.messages.map((m) => [m.body, m.membersOnly])).toEqual([
      ["can **you** come?", false],
      ["from the first", true],
      ["from the second", true],
    ]);
    expect(seen.places.map((p) => p.key).filter((key) => key !== "main")).toEqual(["dm:ana~me"]);
    await toAna(room);
    expect([asked, sent.map(([, o]) => o.room)]).toEqual([[], ["dm000001"]]);
    room.stop();
  });

  test("while the channel still loads, or the connection is gone, nothing goes out open", async () => {
    const { room, sent, hears, tells } = await phone();
    hears(older);
    await wait(100);
    await expect(toAna(room)).rejects.toThrow(UNSURE);
    tells({ _tag: "Synced", head: 3 });
    tells({ _tag: "Down" });
    tells({ _tag: "Open" });
    await expect(toAna(room)).rejects.toThrow(UNSURE);
    expect(sent).toEqual([]);
    room.stop();
  });

  test("a message whose key hasn't arrived could be the room: it waits, then goes into the room", async () => {
    let opened: unknown[] = [{ seq: 2, unread: true, later: true }];
    const { room, sent, hears, tells } = await phone({ opens: () => opened });
    hears(older);
    tells({ _tag: "Unread", seq: 2, row, later: true });
    tells({ _tag: "Synced", head: 3 });
    await wait(100);
    await expect(toAna(room)).rejects.toThrow(UNSURE);
    expect(sent).toEqual([]);
    opened = [made];
    await toAna(room);
    expect(sent.map(([, o]) => o.room)).toEqual(["dm000001"]);
    room.stop();
  });

  test("a message that can never be read doesn't hold it up", async () => {
    const { room, sent, hears, tells } = await phone();
    hears(older);
    tells({ _tag: "Unread", seq: 2, row });
    tells({ _tag: "Synced", head: 3 });
    await wait(100);
    await toAna(room);
    expect(sent).toHaveLength(1);
    room.stop();
  });

  test("a room from before the loaded part is found in the saved state, or nothing is sent", async () => {
    let saved: FoldBase | null = null;
    const { room, sent, hears, tells } = await phone({ head: 500, snapshot: () => saved });
    hears(said(500, "bot", "lunch?"));
    tells({ _tag: "Synced", head: 3 });
    await wait(100);
    await expect(toAna(room)).rejects.toThrow(UNSURE);
    fold([older, made, said(99, "bot", "hello")], seats as Roster, 0, null, null, null, (b) => (saved = b));
    await expect(toAna(room)).rejects.toThrow(UNSURE);
    fold([older, made, said(499, "bot", "hello")], seats as Roster, 0, null, null, null, (b) => (saved = b));
    await toAna(room);
    expect(sent.map(([, o]) => o.room)).toEqual(["dm000001"]);
    room.stop();
  });

  test("somebody the members' list doesn't name yet is not taken for an agent", async () => {
    let listed: unknown[] = seats.filter((s) => s.name !== "ana");
    const { room, sent, hears, tells } = await phone({ roster: () => listed });
    hears(older);
    tells({ _tag: "Synced", head: 3 });
    await wait(100);
    await expect(toAna(room)).rejects.toThrow(UNSURE);
    listed = seats;
    hears(made);
    tells({ _tag: "Roster" });
    await toAna(room);
    expect(sent.map(([, o]) => o.room)).toEqual(["dm000001"]);
    room.stop();
  });

  test("while the members can't be read, nothing goes out open, to anybody", async () => {
    let fails = false;
    const { room, sent, hears, tells } = await phone({
      roster: () => {
        if (fails) throw new Error("no answer");
        return seats;
      },
    });
    hears(older);
    tells({ _tag: "Synced", head: 3 });
    await wait(100);
    fails = true;
    tells({ _tag: "Roster" });
    await expect(toAna(room)).rejects.toThrow(UNSURE);
    await expect(room.send("yes", null, [], "dm:bot~me")).rejects.toThrow("nothing was sent");
    expect(sent).toEqual([]);
    fails = false;
    await room.send("yes", null, [], "dm:bot~me");
    expect(sent.map(([, o]) => o.to)).toEqual([["bot"]]);
    room.stop();
  });

  test("a number the phone has heard of but not received holds the line", async () => {
    const { room, sent, hears, tells } = await phone({ head: 1 });
    hears(older);
    tells({ _tag: "Synced", head: 1 });
    tells({ _tag: "Head", seq: 2 });
    await wait(100);
    await expect(toAna(room)).rejects.toThrow(UNSURE);
    expect(sent).toEqual([]);
    hears(made);
    await toAna(room);
    expect(sent.map(([, o]) => o.room)).toEqual(["dm000001"]);
    room.stop();
  });

  test("a line whose key hasn't come is remembered over a restart, also when it couldn't be kept", async () => {
    for (const kept of [row, null]) {
      const saved: unknown[] = [];
      const keep = async (_code: string, state: unknown) => (saved.push(state), { e: 0, iv: "", ct: "" });
      const first = await phone({ keep });
      first.tells({ _tag: "Message", message: older, row: { ...row, seq: 1 } });
      first.tells({ _tag: "Unread", seq: 2, row: kept, later: true });
      first.tells({ _tag: "Synced", head: 3 });
      await wait(100);
      const held = await first.room.held();
      first.room.stop();
      expect(saved).toMatchObject([{ v: 2, waits: [2], whole: true }]);

      const opens = (rows: CachedRow[]) => rows.map((r) => (r.seq === 1 ? older : { seq: r.seq, unread: true }));
      const { room, sent, follows, hears, tells } = await phone({ opens, openKept: async () => saved[0] }, held);
      tells({ _tag: "Synced", head: 3 });
      await wait(100);
      await expect(toAna(room)).rejects.toThrow(UNSURE);
      expect(follows).toEqual(kept ? [2] : [2, 0]);
      expect(sent).toEqual([]);
      if (!kept) {
        hears(older, made);
        tells({ _tag: "Synced", head: 3 });
        await toAna(room);
        expect(sent.map(([, o]) => o.room)).toEqual(["dm000001"]);
      }
      room.stop();
    }
  });

  test("a line whose key came but whose reading fails no longer holds a direct message, also after a restart", async () => {
    const saved: unknown[] = [];
    const keep = async (_code: string, state: unknown) => (saved.push(state), { e: 0, iv: "", ct: "" });
    const waits = { seq: 2, unread: true, later: true };
    const fails = { seq: 2, unread: true, failed: true };
    let two: object = waits;
    const opens = (rows: CachedRow[]) => rows.map((r) => (r.seq === 1 ? older : two));
    const first = await phone({ keep, opens });
    first.tells({ _tag: "Message", message: older, row: { ...row, seq: 1 } });
    first.tells({ _tag: "Unread", seq: 2, row, later: true });
    first.tells({ _tag: "Synced", head: 3 });
    await wait(100);
    const before = await first.room.held();
    await expect(toAna(first.room)).rejects.toThrow(UNSURE);
    two = fails;
    await toAna(first.room);
    expect(first.sent).toHaveLength(1);
    first.room.stop();

    const { room, sent, follows, tells } = await phone({ opens, openKept: async () => saved[0] }, before);
    tells({ _tag: "Synced", head: 3 });
    await wait(100);
    await toAna(room);
    expect([follows, sent.length]).toEqual([[2], 1]);
    room.stop();
  });

  test("what the phone keeps stops before a line that failed to read, until twice the length has come", async () => {
    for (const [last, n, from] of [
      [600, 99, 100],
      [1_000, 600, 601],
    ] as const) {
      const saved: { base: { n: number } | null }[] = [];
      const keep = async (_code: string, state: unknown) => (saved.push(state as { base: { n: number } | null }), { e: 0, iv: "", ct: "" });
      const { room, tells } = await phone({ head: last, keep });
      for (let seq = 1; seq <= last; seq++)
        tells(seq === 100 ? { _tag: "Unread", seq, row: { ...row, seq }, failed: true } : { _tag: "Message", message: said(seq, "bot", `line ${seq}`), row: { ...row, seq } });
      tells({ _tag: "Synced", head: last });
      await wait(100);
      const held = await room.held();
      expect([saved.at(-1)?.base?.n, held?.rows[0]?.seq, held?.rows.length]).toEqual([n, from, last - n]);
      room.stop();
    }
  });

  test("a long tail of lines that fail to read stays small on the phone, no readable line is lost over a restart, and the window is the usual one again afterwards", async () => {
    const saved: { base: { n: number } | null }[] = [];
    const keep = async (_code: string, state: unknown) => (saved.push(state as { base: { n: number } | null }), { e: 0, iv: "", ct: "" });
    const heldIn = (room: Room) => room as unknown as { rows: Map<number, CachedRow>; failed: Set<number>; messages: Message[] };
    const reads = (seq: number) => seq <= 300 || seq > 1_500;
    const coming = (seq: number) => ({ row: { ...row, seq }, ...(reads(seq) ? { _tag: "Message", message: said(seq, "bot", `line ${seq}`) } : { _tag: "Unread", seq, failed: true }) });
    const come = async (tells: (ev: never) => void, from: number, to: number) => {
      for (let seq = from; seq <= to; seq++) tells(coming(seq) as never);
      await wait(100);
    };

    const first = await phone({ head: 300, keep });
    await come(first.tells as (ev: never) => void, 1, 1_500);
    expect([heldIn(first.room).failed.size, heldIn(first.room).rows.size]).toEqual([100, 400]);
    const held = await first.room.held();
    first.room.stop();

    const opens = (rows: CachedRow[]) => rows.map((r) => (reads(r.seq) ? said(r.seq, "bot", `line ${r.seq}`) : { seq: r.seq, unread: true, failed: true }));
    const { room, follows, tells } = await phone({ head: 1_500, keep, opens, openKept: async () => saved.at(-1) }, held);
    expect(follows).toEqual([1_500]);
    expect(heldIn(room).messages.map((m) => m.seq)).toEqual(Array.from({ length: 300 }, (_, i) => i + 1));
    expect(heldIn(room).failed.size).toBe(100);

    await come(tells as (ev: never) => void, 1_501, 2_400);
    expect((await room.held())?.rows).toHaveLength(400);
    expect(saved.at(-1)?.base?.n).toBe(2_000);

    await come(tells as (ev: never) => void, 2_401, 4_600);
    expect([heldIn(room).failed.size, heldIn(room).rows.size, heldIn(room).messages.length]).toEqual([0, 400, 1_500]);
    room.stop();
  });

  test("what the relay's saved state covers doesn't count as missing after the reload", async () => {
    let saved: FoldBase | null = null;
    fold([older, made, said(499, "bot", "hello")], seats as Roster, 0, null, null, null, (b) => (saved = b));
    const { room, sent, tells } = await phone({ head: 500, snapshot: () => saved });
    tells({ _tag: "Unread", seq: 500, row: null, later: true });
    tells({ _tag: "Synced", head: 500 });
    await wait(100);
    await toAna(room);
    expect(sent.map(([, o]) => o.room)).toEqual(["dm000001"]);
    room.stop();

    saved = null;
    fold([older, said(499, "bot", "hello")], seats as Roster, 0, null, null, null, (b) => (saved = b));
    const none = await phone({ head: 500, snapshot: () => saved });
    none.tells({ _tag: "Unread", seq: 500, row: null, later: true });
    none.tells({ _tag: "Synced", head: 500 });
    await wait(100);
    await expect(toAna(none.room)).rejects.toThrow(UNSURE);
    expect(none.follows).toEqual([100, 100]);
    none.tells({ _tag: "Unread", seq: 450, row, later: true });
    none.hears(said(500, "bot", "lunch?"));
    none.tells({ _tag: "Synced", head: 500 });
    await toAna(none.room);
    expect(none.sent.map(([, o]) => o.room)).toEqual(["dm000009"]);
    none.room.stop();
  });

  test("what an earlier version kept proves nothing: it loads once from the start", async () => {
    const old = { v: 1, bv: BASE_WIRE_VERSION, since: 0, last: 3, base: null };
    const { room, follows } = await phone({ opens: () => [older], openKept: async () => old }, { resume: { e: 0, iv: "", ct: "" }, rows: [{ ...row, seq: 1 }] });
    expect(follows).toEqual([0]);
    room.stop();
  });

  test("an answer to a person's open question goes out only as the person saw it", async () => {
    const { room, sent, views, hears, tells } = await phone();
    const question = said(1, "ana", "at ten?", { kind: "ask", to: ["me"], dm: true });
    const told = () => views.at(-1)!.asks.map((a) => [a.seq, a.readByAll]);
    hears(question);
    await wait(100);
    await expect(room.answer(1, "yes", false)).rejects.toThrow(UNSURE);
    tells({ _tag: "Synced", head: 3 });
    expect(told()).toEqual([[1, false]]);
    hears(made);
    for (let press = 0; press < 2; press++) await expect(room.answer(1, "yes", false)).rejects.toThrow(UNSURE);
    expect(sent).toEqual([]);
    expect(told()).toEqual([[1, true]]);
    await room.answer(1, "yes", true);
    expect(sent.map(([, o]) => [o.to, o.re, o.pick])).toEqual([[["ana"], [1], true]]);
    room.stop();
  });

  test("an open answer passes the same checks when the two have a room; a line into the room needs none", async () => {
    let fails = false;
    const { room, sent, hears, tells } = await phone({
      roster: () => {
        if (fails) throw new Error("no answer");
        return seats;
      },
    });
    hears(said(1, "ana", "at ten?", { kind: "ask", to: ["me"], dm: true }), made, said(3, "ana", "or at eleven?", { kind: "ask", to: ["me"], room: "dm000001" }));
    tells({ _tag: "Synced", head: 3 });
    await wait(100);
    const refused = async () => {
      await expect(room.answer(1, "yes", true)).rejects.toThrow(UNSURE);
      expect(sent).toEqual([]);
    };
    fails = true;
    tells({ _tag: "Roster" });
    await refused();
    fails = false;
    tells({ _tag: "Head", seq: 4 });
    await refused();
    tells({ _tag: "Unread", seq: 4, row, later: true });
    await refused();
    await toAna(room);
    await room.answer(3, "yes", false);
    expect(sent.map(([, o]) => [o.room, o.re])).toEqual([
      ["dm000001", undefined],
      [undefined, [3]],
    ]);
    room.stop();
  });

  test("what fails while the phone waits holds the answer, until a new press", async () => {
    for (const waits of ["a row", "the saved state"]) {
      let release = (): void => {};
      const held = new Promise<void>((done) => (release = done));
      let fails = false;
      let saved: FoldBase | null = null;
      const question = said(waits === "a row" ? 1 : 499, "ana", "at ten?", { kind: "ask", to: ["me"], dm: true });
      fold([older, said(498, "bot", "hello")], seats as Roster, 0, null, null, null, (b) => (saved = b));
      let looks = 0;
      const { room, sent, hears, tells } = await phone({
        head: waits === "a row" ? 3 : 500,
        roster: () => {
          if (fails) throw new Error("no answer");
          return seats;
        },
        snapshot: () => (looks++ ? held.then(() => saved) : null),
        opens: () => held.then(() => [said(3, "bot", "lunch?")]),
      });
      hears({ ...made, seq: question.seq + 1 }, question);
      if (waits === "a row") tells({ _tag: "Unread", seq: 3, row: { ...row, seq: 3 }, later: true });
      tells({ _tag: "Synced", head: waits === "a row" ? 3 : 500 });
      await wait(100);
      const refused = room.answer(question.seq, "yes", true).then(String, String);
      await wait(10);
      fails = true;
      tells({ _tag: "Roster" });
      await wait(10);
      release();
      expect(await refused).toContain(UNSURE);
      expect(sent).toEqual([]);
      fails = false;
      await wait(100);
      expect(sent).toEqual([]);
      await room.answer(question.seq, "yes", true);
      expect(sent.map(([, o]) => o.re)).toEqual([[question.seq]]);
      room.stop();
    }
  });

  test("a line to a person is held as well when the connection goes while the phone waits", async () => {
    let release = (): void => {};
    const held = new Promise<void>((done) => (release = done));
    const { room, sent, hears, tells } = await phone({ opens: () => held.then(() => [said(3, "bot", "lunch?")]) });
    hears(older);
    tells({ _tag: "Unread", seq: 3, row: { ...row, seq: 3 }, later: true });
    tells({ _tag: "Synced", head: 3 });
    await wait(100);
    const refused = toAna(room).then(String, String);
    tells({ _tag: "Down" });
    release();
    expect(await refused).toContain(UNSURE);
    expect(sent).toEqual([]);
    room.stop();
  });

  test("typing, a picture or a newer tap ends the move a notification had begun, for good", async () => {
    const moves = new Moves();
    const slow = (place: string) => () => wait(20).then(() => place);
    expect(await moves.find(slow("dm:ana~me"))).toBe("dm:ana~me");
    const typed = moves.find(slow("dm:ana~me"));
    moves.stay();
    expect(await typed).toBeNull();
    const [first, second] = [moves.find(() => wait(40).then(() => "dm:ana~me")), moves.find(slow("dm:bot~me"))];
    expect(await second).toBe("dm:bot~me");
    expect(await first).toBeNull();
  });

  test("a notification finds the conversation its message is in, once the message is there", async () => {
    const { room, hears } = await phone();
    const finds = room.placeOf(3);
    await wait(150);
    hears(older, made, inside, said(4, "bot", "lunch?"));
    expect(await finds).toBe("dm:ana~me");
    expect(await room.placeOf(4)).toBe("main");
    room.stop();
  });
});

const KEY = newChannelKey();
const ROOM_ID = "room-t1028";
const KEYS = { "0": KEY };
const T0 = 1_700_000_000_000;

interface Logged {
  message: Message;
  row: CachedRow;
}

let people: Record<string, Identity> = {};
let roster: Member[] = [];
let log: Logged[] = [];

const bodyOf = (seq: number): string => `message ${seq} says the build for T${seq} is green`;

async function channelLog(n: number): Promise<Logged[]> {
  const out: Logged[] = [];
  for (let seq = 1; seq <= n; seq++) {
    const from = seq % 3 ? "lead" : "jow";
    const ts = T0 + seq * 1_000;
    const ev: Event | null =
      seq % 40 === 1
        ? { op: "task.add", title: `ship part ${seq}`, owner: "lead", review: "jow" }
        : seq % 40 === 20
          ? { op: "task.update", task: seq - 19, state: "review", at: `sha${seq}` }
          : seq % 13 === 0
            ? { op: "react", seq: seq - 1, emoji: "👍" }
            : null;
    const draft = ev
      ? { v: 1 as const, id: crypto.randomUUID(), ts, from, kind: "event" as const, body: "", ev }
      : { v: 1 as const, id: crypto.randomUUID(), ts, from, kind: "msg" as const, body: bodyOf(seq) };
    const p = await sign(people[from]!, draft);
    const env = { seq, ts, e: 0, ...(await seal(KEY, ROOM_ID, p)) };
    out.push({ message: received(p, seq, ts, await verify(p)), row: await packEnvelope(KEY, ROOM_ID, 0, env) });
  }
  return out;
}

function snapshotAt(n: number): FoldBase | null {
  let base: FoldBase | null = null;
  fold(
    log.slice(0, n).map((l) => l.message),
    roster,
    Date.now(),
    null,
    null,
    null,
    (b) => (base = b),
  );
  return base;
}

interface Phone {
  head: number;
  upto?: number;
  offline?: number;
  keys?: Record<string, string>;
}

function phoneOn(p: Phone) {
  const seen = { follows: [] as number[], snapshots: 0, opened: 0, lines: [] as string[], states: [] as ChannelState[] };
  let offline = p.offline ?? 0;
  const keys = p.keys ?? KEYS;
  const keyring = {
    call: async (_code: string, op: string): Promise<unknown> => {
      if (op === "head") {
        if (offline-- > 0) throw new Error("the relay can't be reached");
        return p.head;
      }
      if (op === "members") return roster;
      if (op === "snapshot") {
        seen.snapshots += 1;
        return snapshotAt(Math.max(0, p.head - 400));
      }
      return null;
    },
    follow: (_code: string, since: number, on: (ev: unknown) => void): (() => void) => {
      seen.follows.push(since);
      queueMicrotask(() => {
        on({ _tag: "Open" });
        for (const l of log.slice(since, p.upto ?? p.head)) on({ _tag: "Message", message: l.message, row: l.row });
      });
      return () => {};
    },
    presence: async () => null,
    keep: (_code: string, state: object) => packKept(KEY, ROOM_ID, 0, state),
    openKept: (_code: string, sealed: unknown) => openKept(sealed, ROOM_ID, keys),
    openRows: (_code: string, rows: unknown[]) => {
      seen.opened += 1;
      return openRows(rows, ROOM_ID, keys);
    },
  } as unknown as Keyring;
  const seat = { code: "code", label: "jow", idName: "jow", name: "general", pk: people.jow!.pk, access: {} } as unknown as ChannelIdentityView;
  const room = new Room(keyring, seat, {
    emit: () => {},
    lost: () => {},
    person: () => null,
    log: (line) => void seen.lines.push(line),
    devices: () => {},
    needs: (state) => (seen.states.push(state), []),
  });
  return { room, seen };
}

async function keptAt(p: Phone): Promise<Held> {
  const { room } = phoneOn(p);
  await room.start();
  await wait(150);
  const held = await room.held();
  room.stop();
  if (!held) throw new Error("the phone kept nothing");
  return held;
}

async function settled(p: Phone, kept?: unknown) {
  const phone = phoneOn(p);
  await phone.room.start(kept);
  await wait(150);
  phone.room.stop();
  return phone.seen;
}

describe("a cold phone launch fetches only what's new (T1028)", () => {
  beforeAll(async () => {
    people = { jow: await generateIdentity("jow"), lead: await generateIdentity("lead") };
    roster = [
      { name: "jow", pk: people.jow!.pk, owner: true, at: 0, active: true, kind: "human" },
      { name: "lead", pk: people.lead!.pk, owner: false, at: 0, active: true, kind: "agent", role: "lead" },
    ] as Member[];
    log = await channelLog(470);
  });

  test("kept rows resume from the last seq, with no snapshot, and fold to what a full fetch gives", async () => {
    const kept = await keptAt({ head: 440 });
    const resumed = await settled({ head: 470 }, kept);
    expect(resumed.follows).toEqual([440]);
    expect(resumed.snapshots).toBe(0);
    expect(resumed.opened).toBe(1);
    const full = await settled({ head: 470 });
    expect(full.follows).toEqual([70]);
    expect(full.snapshots).toBe(1);
    expect(resumed.states.at(-1)).toEqual(full.states.at(-1)!);
    expect(resumed.states.at(-1)!.tasks.size).toBeGreaterThan(5);
  });

  test("a phone that held more than the window keeps the newest rows over a folded base, and still folds the same", async () => {
    const kept = await keptAt({ head: 420, upto: 460 });
    expect(kept.rows.length).toBe(400);
    expect(kept.rows[0]!.seq).toBe(61);
    const resumed = await settled({ head: 470 }, kept);
    expect(resumed.follows).toEqual([460]);
    expect(resumed.snapshots).toBe(0);
    const full = await settled({ head: 470 });
    expect(resumed.states.at(-1)).toEqual(full.states.at(-1)!);
  });

  test("a gap wider than the window goes back to the window and a snapshot", async () => {
    const kept = await keptAt({ head: 60 });
    const seen = await settled({ head: 470 }, kept);
    expect(seen.follows).toEqual([70]);
    expect(seen.snapshots).toBe(1);
    expect(seen.lines).toEqual([]);
  });

  test("nothing kept, or the old view-only blob, loads the window and a snapshot", async () => {
    for (const kept of [undefined, { view: { e: 0, iv: "x", ct: "y" } }]) {
      const seen = await settled({ head: 470 }, kept);
      expect(seen.follows).toEqual([70]);
      expect(seen.snapshots).toBe(1);
      expect(seen.opened).toBe(0);
    }
  });

  test("rows that are damaged or sealed with keys this phone no longer holds are dropped", async () => {
    const kept = await keptAt({ head: 440 });
    const damaged = { ...kept, rows: kept.rows.map((r, i) => (i === 7 ? { ...r, ct: `${r.ct.slice(0, -4)}AAAA` } : r)) };
    const moved = { ...kept, rows: kept.rows.map((r, i) => (i === 3 ? { ...r, seq: r.seq + 1 } : r)) };
    const garbled = { ...kept, resume: { e: 0, iv: "nope", ct: "nope" } };
    for (const [bad, keys] of [
      [damaged, KEYS],
      [moved, KEYS],
      [garbled, KEYS],
      [kept, { "0": newChannelKey() }],
    ] as const) {
      const seen = await settled({ head: 470, keys }, bad);
      expect(seen.follows).toEqual([70]);
      expect(seen.snapshots).toBe(1);
      expect(seen.lines).toEqual(["a channel's kept history didn't open, so it loads from the relay again"]);
    }
  });

  test("a retry inside connect resumes from the rows it already opened", async () => {
    const kept = await keptAt({ head: 440 });
    const phone = phoneOn({ head: 470, offline: 1 });
    await phone.room.start(kept);
    expect(phone.seen.follows).toEqual([]);
    await wait(700);
    phone.room.stop();
    expect(phone.seen.follows).toEqual([440]);
    expect(phone.seen.snapshots).toBe(0);
    expect(phone.seen.opened).toBe(1);
  });

  test("what the phone hands over to keep is sealed: no message text in it", async () => {
    const kept = JSON.stringify(await keptAt({ head: 440 }));
    for (const seq of [41, 200, 439]) expect(kept).not.toContain(bodyOf(seq));
    expect(kept).not.toContain("ship part");
    expect(kept).not.toContain(people.lead!.pk);
  });
});
