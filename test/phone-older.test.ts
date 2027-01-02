import { describe, expect, test } from "bun:test";
import type { CachedRow } from "@kiwi/core/cache-row.ts";
import { RelayError } from "@kiwi/core/client/relay-errors.ts";
import type { Event, Message } from "@kiwi/core/protocol.ts";
import { fold, type FoldBase, type Roster } from "@kiwi/core/state.ts";

import type { ChannelIdentityView } from "../desktop/src/bridge.ts";
import type { Keyring } from "../desktop/src/keyring.ts";
import { Older } from "../ios/engine/older.ts";
import { Room, type Held } from "../ios/engine/room.ts";
import type { OlderView, RoomView } from "../ios/engine/wire.ts";

const T0 = Date.now() - 24 * 60 * 60_000;
const wait = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
const roster: Roster = [
  { name: "me", pk: "pk-me", owner: false, at: 0, active: true, kind: "human" },
  { name: "ana", pk: "pk-ana", owner: false, at: 0, active: true, kind: "human" },
  { name: "bo", pk: "pk-bo", owner: true, at: 0, active: true, kind: "human" },
  { name: "bot", pk: "pk-bot", owner: false, at: 0, active: true, kind: "agent" },
];

type Said = Partial<Message>;
const event = (from: string, ev: Event): Said => ({ from, kind: "event", body: "", ev });
const person = (name: string) => ({ name, pk: `pk-${name}` });
const room = (id: string, ...names: string[]): Said => event("bo", { op: "room.create", id, name: id, members: names.map(person) });
const TASK = event("bo", { op: "task.add", title: "paint the fence" });

function channel(head: number, said: Record<number, Said>): Message[] {
  return Array.from({ length: head }, (_, i) => {
    const seq = i + 1;
    const from = said[seq]?.from ?? "bo";
    return { v: 1, id: `m${seq}`, seq, from, pk: `pk-${from}`, sigOk: true, kind: "msg", body: `line ${seq}`, ts: T0 + seq * 1_000, rts: T0 + seq * 1_000, ...said[seq] } as Message;
  });
}

interface Relay {
  first?: number;
  places?: boolean;
  authors?: boolean;
  locked?: number[];
  unsigned?: number[];
}

function phone(log: Message[], { first = 1, places = true, authors = true, locked = [], unsigned = [] }: Relay = {}) {
  const head = log.length;
  const made: { base?: FoldBase } = {};
  fold(log, roster, Date.now(), null, null, null, (b) => void (made.base = b));
  const { olderPlaces, ...bare } = made.base!;
  if (!authors) delete bare.authors;
  const base = places && olderPlaces ? { ...bare, olderPlaces } : bare;
  const reads: number[] = [];
  const sent: unknown[] = [];
  const pictures: unknown[] = [];
  const views: RoomView[] = [];
  let on: (ev: unknown) => void = () => {};
  let refuse: (read: number) => Promise<void> | void = () => {};
  const keyring = {
    keep: async (_code: string, state: object) => JSON.parse(JSON.stringify(state)) as unknown,
    openKept: async (_code: string, kept: unknown) => kept,
    call: async (_code: string, op: string, arg: unknown): Promise<unknown> => {
      if (op === "head") return head;
      if (op === "members") return roster;
      if (op === "snapshot") return base;
      if (op === "image") return (pictures.push(arg), "picture");
      if (op === "send") return sent.push(arg);
      return null;
    },
    olderRows: async (_code: string, before: number, limit: number) => {
      reads.push(before);
      await refuse(reads.length);
      const since = Math.max(0, before - 1 - limit);
      const rows = log.filter((m) => m.seq > since && m.seq < before && m.seq >= first).map((m) => ({ seq: m.seq, e: 0, iv: "", ct: "" }));
      return { rows, done: since === 0 || !rows.length || rows[0]!.seq > since + 1 };
    },
    openRows: async (_code: string, rows: CachedRow[]) =>
      rows.map((r) => (locked.includes(r.seq) ? { seq: r.seq, unread: true } : { ...log[r.seq - 1]!, sigOk: log[r.seq - 1]!.sigOk && !unsigned.includes(r.seq) })),
    follow: (_code: string, _since: number, next: (ev: unknown) => void) => {
      on = next;
      return () => {};
    },
    presence: async () => null,
  } as unknown as Keyring;
  const seat = { code: "code", label: "me", idName: "me", name: "general", pk: "pk-me", access: {} } as unknown as ChannelIdentityView;
  const r = new Room(keyring, seat, { emit: (v) => void views.push(v), lost: () => {}, person: () => null, log: () => {}, devices: () => {} });
  const hears = (...messages: Message[]) => {
    for (const message of messages) on({ _tag: "Message", message, row: { seq: message.seq, e: 0, iv: "", ct: "" } });
  };
  return {
    room: r,
    reads,
    sent,
    pictures,
    hears,
    view: () => views.at(-1)!,
    refuses: (how: typeof refuse) => void (refuse = how),
    start: async (kept?: Held) => {
      await r.start(kept);
      on({ _tag: "Open" });
      if (!kept) hears(...log.slice(Math.max(0, head - 400)).filter((m) => m.seq >= first));
      on({ _tag: "Synced", head });
      await wait(90);
    },
  };
}

async function open(log: Message[], relay?: Relay) {
  const p = phone(log, relay);
  await p.start();
  return p;
}

type Phone = ReturnType<typeof phone>;

async function toTheEnd(p: Phone, place: string, from = Infinity): Promise<{ lines: OlderView["messages"]; answers: OlderView[] }> {
  const answers: OlderView[] = [];
  let before = Math.min(from, p.view().head + 1);
  while (answers.length < 60) {
    const answer = await p.room.earlier(place, before);
    if (answer.wait) throw new Error("the walk ran into the limit");
    answers.push(answer);
    before = answer.before;
    if (answer.end !== "more") break;
  }
  const lines = new Map(answers.flatMap((a) => a.messages).map((m) => [m.seq, m]));
  return { lines: [...lines.values()].sort((a, b) => a.seq - b.seq), answers };
}

async function fresh(log: Message[], place: string, relay?: Relay): Promise<OlderView["messages"]> {
  const p = await open(log, relay);
  const { lines } = await toTheEnd(p, place, 300);
  p.room.stop();
  return lines;
}

const seqs = (lines: readonly { seq: number }[]) => lines.map((m) => m.seq);
const leftIn = (answers: readonly OlderView[]) => answers.reduce((n, a) => n + a.left, 0);

describe("a phone reads the older messages of a conversation (#3918)", () => {
  test("what the engine holds comes first, then pages, until the real beginning", async () => {
    const p = await open(channel(1_000, {}));
    const held = await p.room.earlier("main", 701);
    expect([p.reads, held.messages.length, held.end]).toEqual([[], 100, "more"]);
    const { lines, answers } = await toTheEnd(p, "main", held.before);
    expect(seqs(lines)).toEqual(Array.from({ length: 600 }, (_, i) => i + 1));
    expect(p.reads).toEqual([601, 401, 201]);
    expect(answers.at(-1)).toMatchObject({ before: 1, end: "start", left: 0, wait: 0, error: null });
    p.room.stop();
  });

  test("a quiet conversation takes five pages at a time and goes on where it stopped", async () => {
    const p = await open(channel(3_000, { 2: TASK, 3: { from: "ana", re: [2], body: "which colour?" } }));
    const first = await p.room.earlier("task:2", 3_001);
    expect(first).toEqual({ messages: [], before: 1_601, end: "more", left: 0, wait: 0, error: null });
    expect(p.reads).toEqual([2_601, 2_401, 2_201, 2_001, 1_801]);
    const { lines, answers } = await toTheEnd(p, "task:2", first.before);
    expect(seqs(lines)).toEqual([2, 3]);
    expect(answers.at(-1)!.end).toBe("start");
    expect(new Set(p.reads).size).toBe(p.reads.length);
    p.room.stop();
  });

  test("a second look from the top, after more than the engine keeps of it, skips nothing", async () => {
    const p = await open(channel(6_000, { 2: TASK, 4_500: { task: 2 }, 5_500: { task: 2 } }));
    let before = 6_001;
    for (let i = 0; i < 5; i++) before = (await p.room.earlier("task:2", before)).before;
    expect([before, p.reads.length]).toEqual([601, 25]);
    const again = await p.room.earlier("task:2", 6_001);
    expect([seqs(again.messages), p.reads.length, p.reads.at(-1)]).toEqual([[5_500], 30, 4_801]);
    p.room.stop();
  }, 30_000);

  test("where the relay dropped its oldest messages, it isn't the beginning", async () => {
    const p = await open(channel(1_000, {}), { first: 350 });
    const { lines, answers } = await toTheEnd(p, "main", 601);
    expect([lines[0]!.seq, answers.at(-1)!.end]).toEqual([350, "gone"]);
    const nothing = await open(channel(1_000, {}), { first: 601 });
    expect(await nothing.room.earlier("main", 601)).toMatchObject({ messages: [], end: "gone" });
    for (const x of [p, nothing]) x.room.stop();
  });

  test("a short channel is whole without a single page", async () => {
    const p = await open(channel(20, {}));
    expect(await p.room.earlier("main", 1)).toEqual({ messages: [], before: 1, end: "start", left: 0, wait: 0, error: null });
    expect(p.reads).toEqual([]);
    p.room.stop();
  });
});

describe("an old line stands only where it belongs for sure", () => {
  const old = {
    2: TASK,
    3: room("ours0001", "bo", "me"),
    4: room("them0001", "bo", "ana"),
    10: { room: "ours0001", body: "for us" },
    11: { room: "them0001", body: "only for them" },
    12: { re: [10], body: "for us too" },
    13: { re: [11], body: "theirs too" },
    14: { re: [2], room: "them0001", body: "theirs, in the task" },
    15: { re: [2], body: "in the task" },
    16: { re: [15], body: "in the task too" },
    17: { body: "for all" },
    60: { ...TASK, id: "m50" },
  } satisfies Record<number, Said>;
  const at = (lines: readonly { seq: number }[]) => seqs(lines).filter((seq) => seq >= 10 && seq <= 17);

  test("rooms, tasks and replies, far behind what the channel's state still knows one by one", async () => {
    const log = channel(6_000, old);
    const p = await open(log);
    const main = await toTheEnd(p, "main", 300);
    expect(at(main.lines)).toEqual([17]);
    expect(at(await fresh(log, "room:ours0001"))).toEqual([10, 12]);
    expect(at(await fresh(log, "task:2"))).toEqual([15, 16]);
    expect(leftIn(main.answers)).toBe(0);
    expect(JSON.stringify(main)).not.toContain("their");
    await expect(p.room.earlier("room:them0001", 300)).rejects.toThrow("isn't open to you");
    p.room.stop();
  }, 30_000);

  test("without the saved places a reply is left out and counted, never put elsewhere", async () => {
    const log = channel(6_000, old);
    const p = await open(log, { places: false });
    const main = await toTheEnd(p, "main", 300);
    expect(at(main.lines)).toEqual([17]);
    expect(leftIn(main.answers)).toBe(9);
    expect(at(await fresh(log, "room:ours0001", { places: false }))).toEqual([10]);
    expect(JSON.stringify(main)).not.toContain("their");
    p.room.stop();
  }, 30_000);

  test("who was let into a room later reads its old lines, who was taken out doesn't", async () => {
    const list = (...names: string[]) => event("bo", { op: "room.members", id: "them0001", name: "them0001", members: names.map(person) });
    const inside = await open(channel(1_000, { ...old, 100: list("bo", "ana", "me") }));
    expect(at((await toTheEnd(inside, "room:them0001", 300)).lines)).toEqual([11, 13]);
    const taken = { ...old, 4: room("them0001", "bo", "ana", "me"), 100: list("bo", "ana") };
    const outside = await open(channel(1_000, taken));
    await expect(outside.room.earlier("room:them0001", 300)).rejects.toThrow("isn't open to you");
    expect(at((await toTheEnd(outside, "main", 300)).lines)).toEqual([17]);
    for (const x of [inside, outside]) x.room.stop();
  });

  test("a line the channel refused or nobody signed stays out; the note counts those without a sure place, not a locked one", async () => {
    const log = channel(6_000, { 20: { from: "stranger", body: "let me in" }, 21: { sigOk: false, body: "forged" }, 22: { from: "ana", room: "nowhere1", body: "refused" } });
    const p = await open(log, { locked: [30, 31], unsigned: [29] });
    const { lines, answers } = await toTheEnd(p, "main", 300);
    expect(seqs(lines).filter((seq) => seq >= 19 && seq <= 32)).toEqual([19, 23, 24, 25, 26, 27, 28, 32]);
    expect(JSON.stringify(answers)).not.toMatch(/let me in|forged|refused/);
    expect(leftIn(answers)).toBe(2);
    p.room.stop();
    const recent = await open(channel(1_000, { 20: { from: "stranger" }, 21: { sigOk: false }, 22: { from: "ana", room: "nowhere1" } }));
    const near = await toTheEnd(recent, "main", 300);
    expect([seqs(near.lines).filter((seq) => seq >= 19 && seq <= 23), leftIn(near.answers)]).toEqual([[19, 23], 0]);
    recent.room.stop();
  }, 30_000);
});

describe("an old line is shown as it stands now", () => {
  const edit = (from: string, seq: number, body: string) => event(from, { op: "msg.edit", seq, body });
  const gone = (from: string, seq: number) => event(from, { op: "msg.delete", seq });

  test("deleted and edited, as the channel's state says", async () => {
    const said = {
      10: { from: "ana", body: "the typo" },
      11: { from: "ana", body: "the secret", imgs: [{ name: "a.png" }] as unknown as Message["imgs"] },
      12: { from: "ana", body: "hers", imgs: [{ name: "b.png" }] as unknown as Message["imgs"] },
      13: { re: [10], body: "which one?" },
      15: { re: [11], body: "what was that?" },
      200: edit("ana", 10, "first try"),
      201: edit("ana", 10, "the word"),
      202: gone("ana", 11),
      203: edit("bot", 12, "his"),
    };
    const p = await open(channel(1_000, said));
    const { lines, answers } = await toTheEnd(p, "main");
    const line = (seq: number) => lines.find((m) => m.seq === seq)!;
    expect(line(10)).toMatchObject({ body: "the word", shown: "the word", edited: true });
    expect(line(11)).toMatchObject({ body: "", shown: "", plain: "", deleted: true, images: 0 });
    expect(line(12)).toMatchObject({ body: "hers", edited: false, images: 1 });
    expect([line(13).quote?.words, line(15).quote]).toEqual(["the word", { seq: 11, from: "ana", words: "", deleted: true }]);
    expect(JSON.stringify(answers)).not.toMatch(/typo|secret|first try|his/);
    expect([await p.room.image(12, 0), await p.room.image(11, 0), p.pictures]).toEqual(["picture", null, [{ name: "b.png" }]]);
    p.room.stop();
  }, 30_000);

  test("an old edit counts only when the channel's saved state vouches for it", async () => {
    const copied = edit("ana", 12, "the same id twice");
    const said = {
      ...Object.fromEntries([10, 11, 12, 13, 14, 15, 16, 17].map((seq) => [seq, { from: "ana", body: `first words of ${seq}` }])),
      20: { from: "ana", kind: "ask", body: "a question", choices: ["yes", "no"] },
      30: { re: [11], body: "about that" },
      100: edit("ana", 10, "good, and recent"),
      101: edit("ana", 11, "good, and old"),
      102: { ...copied, id: "m50" },
      103: edit("bot", 13, "not the bot's"),
      104: edit("ana", 14, "nobody signed this"),
      105: edit("ana", 15, "old, then changed again"),
      106: edit("ana", 20, "a question stays"),
      200: event("bo", { op: "member.gone", member: "ana", pk: "pk-ana" }),
      201: edit("ana", 16, "late words"),
      5_700: { ...edit("ana", 17, "the same id again"), id: "m5650" },
      5_900: edit("ana", 10, "good, and recent"),
    } as Record<number, Said>;
    const withKey = { ...said, 200: {}, 5_901: edit("ana", 15, "the newest words") } as Record<number, Said>;
    const look = async (log: Message[], relay?: Relay) => {
      const p = await open(log, relay);
      const { lines, answers } = await toTheEnd(p, "main", 300);
      p.room.stop();
      const shown = Object.fromEntries(lines.filter((m) => m.seq >= 10 && m.seq <= 30).map((m) => [m.seq, m.body]));
      return { shown, left: leftIn(answers), quote: lines.find((m) => m.seq === 30)?.quote, text: JSON.stringify(answers) };
    };
    const key = await look(channel(6_000, withKey), { unsigned: [104] });
    expect([10, 11, 12, 13, 14, 15, 16, 17, 20].map((seq) => key.shown[seq])).toEqual([
      "good, and recent",
      undefined,
      undefined,
      "first words of 13",
      "first words of 14",
      "the newest words",
      undefined,
      "first words of 17",
      "a question",
    ]);
    expect([key.left, key.quote]).toEqual([3, null]);
    const removed = await look(channel(6_000, said), { unsigned: [104] });
    expect([removed.shown[16], removed.shown[11], removed.shown[15], removed.left]).toEqual(["first words of 16", undefined, undefined, 4]);
    for (const { text } of [key, removed]) expect(text).not.toMatch(/and old|same id|the bot's|nobody signed|then changed|question stays|late words/);
  }, 30_000);

  test("a line whose author the saved state doesn't know is left out too once somebody edited it", async () => {
    const log = channel(6_000, { 10: { from: "ana", body: "the typo" }, 100: edit("ana", 10, "the word") });
    const p = await open(log, { authors: false });
    const { lines, answers } = await toTheEnd(p, "main", 300);
    expect([seqs(lines).filter((seq) => seq > 8 && seq < 12), leftIn(answers)]).toEqual([[9, 11], 1]);
    p.room.stop();
  });

  test("an edit the state knows counts also where its own row can't be read", async () => {
    const p = await open(channel(6_000, { 5_200: { from: "ana", body: "the typo" }, 5_400: edit("ana", 5_200, "the word") }), { locked: [5_400] });
    const { messages } = await p.room.earlier("main", 5_202);
    expect(messages.at(-1)).toMatchObject({ seq: 5_201 });
    expect(messages.at(-2)).toMatchObject({ seq: 5_200, body: "the word", edited: true });
    p.room.stop();
  });

  test("an edit that leaves the held part while somebody scrolls still counts", async () => {
    const p = await open(channel(6_000, { 10: { from: "ana", body: "the typo" }, 5_900: edit("ana", 10, "the word") }));
    const first = await p.room.earlier("main", 5_601);
    const more = channel(7_700, {}).slice(6_000);
    p.hears(...more);
    await wait(200);
    const { lines } = await toTheEnd(p, "main", first.before);
    expect(lines.find((m) => m.seq === 10)?.body).toBe("the word");
    p.room.stop();
  }, 30_000);
});

describe("a conversation begins where the phone knows it does", () => {
  const begins = (p: Phone, place: string) => {
    p.room.open(place);
    return p.view().whole;
  };

  test("a task the phone holds from its own line on is whole, an older one isn't known to be", async () => {
    const p = await open(channel(1_000, { 590: TASK, 595: { task: 590 }, 700: TASK, 720: { task: 700 } }));
    expect([begins(p, "task:700"), begins(p, "task:590"), begins(p, "main")]).toEqual([true, false, false]);
    p.room.stop();
  });

  test("a task made from an earlier message begins with its own line too", async () => {
    const made = { ...TASK, re: [605] };
    const log = channel(1_000, {
      605: { from: "ana", body: "the fence needs paint" },
      610: { from: "bo", re: [605] },
      700: made,
      710: { from: "ana", re: [605] },
      720: { from: "ana", re: [700] },
      730: { task: 700 },
    });
    const p = await open(log);
    expect(begins(p, "task:700")).toBe(true);
    const { lines, answers } = await toTheEnd(p, "task:700");
    expect([seqs(lines), answers.at(-1)!.end]).toEqual([[700, 720, 730], "start"]);
    p.room.stop();
  });

  test("where the relay dropped the first lines, only what begins after them is whole", async () => {
    const p = await open(channel(300, { 50: TASK, 120: { task: 50 }, 150: TASK, 160: { task: 150 } }), { first: 101 });
    expect([begins(p, "main"), begins(p, "task:50"), begins(p, "task:150")]).toEqual([false, false, true]);
    expect(await p.room.earlier("main", 101)).toMatchObject({ messages: [], end: "gone" });
    p.room.stop();
  });

  test("lines folded away in a long session aren't the beginning any more", async () => {
    const log = channel(2_000, { 1: TASK, 2: { task: 1 }, 299: { task: 1 }, 1_900: TASK, 1_950: { task: 1_900 } });
    const p = phone(log.slice(0, 300));
    await p.start();
    expect([begins(p, "main"), begins(p, "task:1")]).toEqual([true, true]);
    p.hears(...log.slice(300));
    await wait(200);
    expect([begins(p, "main"), begins(p, "task:1"), begins(p, "task:1900")]).toEqual([false, false, true]);
    p.room.stop();
  });

  test("after a restart only what the kept lines hold from its first line is whole", async () => {
    const log = channel(460, { 1: TASK, 2: { task: 1 }, 401: { task: 1 }, 420: TASK, 430: { task: 420 } });
    for (const [head, whole] of [
      [300, [true, true]],
      [460, [false, false]],
    ] as const) {
      const was = phone(log.slice(0, 300));
      await was.start();
      was.hears(...log.slice(300, head));
      await wait(90);
      const kept = await was.room.held();
      was.room.stop();
      const again = phone(log.slice(0, head));
      await again.start(kept!);
      expect([begins(again, "main"), begins(again, "task:1")]).toEqual([...whole]);
      if (head === 460) expect(begins(again, "task:420")).toBe(true);
      again.room.stop();
    }
  });
});

describe("an empty channel begins with its first line", () => {
  const whole = (p: Phone) => p.view().whole;
  const restarted = async (log: Message[], how: Parameters<typeof phone>[1] = {}) => {
    const was = phone([]);
    await was.start();
    expect(whole(was)).toBe(true);
    const kept = await was.room.held();
    was.room.stop();
    const again = phone(log, how);
    await again.start(kept!);
    return again;
  };

  test("also after a restart, and when the first line comes", async () => {
    const again = await restarted([]);
    expect(whole(again)).toBe(true);
    again.hears(...channel(2, {}));
    await wait(90);
    expect([whole(again), seqs(again.view().messages)]).toEqual([true, [1, 2]]);
    again.room.stop();
  });

  test("but not when its first lines were dropped while the phone was off", async () => {
    const log = channel(300, {});
    const again = await restarted(log, { first: 101 });
    expect(whole(again)).toBe(false);
    again.hears(...log.slice(100));
    await wait(90);
    expect(whole(again)).toBe(false);
    again.room.stop();
  });
});

describe("reading old pages never holds up what is new", () => {
  const limited = () => {
    throw new RelayError(429, "too many history reads; wait a minute", "TooMany", 40);
  };

  test("a refusal says how long to wait, asks nothing meanwhile, and new messages and sends go on", async () => {
    const log = channel(3_000, { 2: TASK });
    const p = await open(log);
    p.refuses((read) => (read === 3 ? limited() : undefined));
    const first = await p.room.earlier("task:2", 2_601);
    expect(first).toMatchObject({ messages: [], before: 2_201, end: "more" });
    expect(first.wait).toBeGreaterThan(39_000);
    const again = await p.room.earlier("task:2", first.before);
    expect([p.reads.length, again.before, again.wait > 0]).toEqual([3, 2_201, true]);
    p.hears({ ...log[0]!, id: "new", seq: 3_001, body: "news" });
    await wait(90);
    expect(p.view().messages.at(-1)).toMatchObject({ seq: 3_001, body: "news" });
    await p.room.send("hello", null, [], "main");
    expect(p.sent).toEqual(["hello"]);
    p.room.stop();
  });

  test("the phone stops itself at 30 pages a minute", async () => {
    const p = await open(channel(8_000, { 2: TASK }));
    let before = 8_001;
    let last: OlderView | null = null;
    for (let i = 0; i < 8; i++) before = (last = await p.room.earlier("task:2", before)).before;
    expect([p.reads.length, before]).toEqual([30, 7_601 - 30 * 200]);
    expect(last).toMatchObject({ end: "more", messages: [] });
    expect(last!.wait).toBeGreaterThan(30_000);
    p.room.stop();
  }, 30_000);

  test("a page that fails is said; what was read before it stays", async () => {
    const p = await open(channel(3_000, { 2: TASK }));
    p.refuses(() => Promise.reject(new Error("the relay can't be reached")));
    await expect(p.room.earlier("task:2", 2_601)).rejects.toThrow("can't be reached");
    p.refuses((read) => (read === 3 ? Promise.reject(new Error("the relay can't be reached")) : undefined));
    expect(await p.room.earlier("task:2", 2_601)).toMatchObject({ before: 2_401, end: "more", wait: 0, error: "the relay can't be reached" });
    p.refuses(() => undefined);
    expect(await p.room.earlier("task:2", 2_401)).toMatchObject({ before: 1_401, error: null });
    p.room.stop();
  });

  test("two requests at once read each page once, and a send goes out while a page hangs", async () => {
    const p = await open(channel(1_000, {}));
    let go = (): void => {};
    p.refuses(() => new Promise((done) => (go = done)));
    const both = [p.room.earlier("main", 601), p.room.earlier("main", 601)];
    await wait(10);
    await p.room.send("hello", null, [], "main");
    expect([p.sent, p.reads]).toEqual([["hello"], [601]]);
    go();
    const [a, b] = await Promise.all(both);
    expect([a, a!.messages.length]).toEqual([b!, 200]);
    p.room.stop();
    const quiet = await open(channel(3_000, { 2: TASK }));
    await Promise.all([quiet.room.earlier("task:2", 3_001), quiet.room.earlier("task:2", 3_001)]);
    expect(quiet.reads.length).toBe(5);
    quiet.room.stop();
  });

  test("a page that arrives after the held part moved on doesn't count for the new one", async () => {
    const log = channel(4_000, {});
    const state = fold(log, roster, Date.now());
    let held = log.slice(600, 1_000);
    let go = (): void => {};
    const reads: number[] = [];
    const older = new Older({
      now: () => ({ state, places: undefined, me: "me", head: held.at(-1)!.seq, held }),
      rows: async (before, limit) => {
        reads.push(before);
        if (reads.length === 1) await new Promise<void>((done) => (go = done));
        return { rows: log.slice(Math.max(0, before - 1 - limit), before - 1) as unknown as CachedRow[], done: false };
      },
      open: async (rows) => rows as unknown as Message[],
    });
    const late = older.read("main", 601);
    await wait(10);
    older.forget();
    held = log.slice(3_600);
    go();
    expect((await late).messages).toEqual([]);
    expect(seqs((await older.read("main", 3_601)).messages)).toEqual(Array.from({ length: 200 }, (_, i) => 3_401 + i));
    expect(reads).toEqual([601, 3_601]);
  });

  test("a page for a conversation that was left is dropped", async () => {
    const p = await open(channel(1_000, { 2: TASK }));
    let go = (): void => {};
    p.refuses(() => new Promise((done) => (go = done)));
    const left = p.room.earlier("main", 601);
    await wait(10);
    p.room.open("task:2");
    go();
    expect(await left).toEqual({ messages: [], before: 601, end: "more", left: 0, wait: 0, error: null });
    p.room.stop();
  });
});
