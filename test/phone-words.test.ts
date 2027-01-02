import { beforeAll, describe, expect, test } from "bun:test";
import { openKept, openRows, packEnvelope, packKept, type CachedRow } from "@kiwi/core/cache-row.ts";
import { received } from "@kiwi/core/client/history.ts";
import { newChannelKey, seal } from "@kiwi/core/crypto.ts";
import { generateIdentity, sign, verify, type Identity } from "@kiwi/core/identity.ts";
import type { Message } from "@kiwi/core/protocol.ts";
import type { ChannelState } from "@kiwi/core/state.ts";

import type { ChannelIdentityView } from "../desktop/src/bridge.ts";
import type { Keyring } from "../desktop/src/keyring.ts";
import { asKeptNow, Keeping, keptNow } from "../ios/engine/keeping.ts";
import { Room, type Held } from "../ios/engine/room.ts";
import { standAsk } from "../ios/engine/stand.ts";
import type { NeedView, Push, RoomView } from "../ios/engine/wire.ts";
import { NO_CHANGES } from "../ios/engine/words.ts";

const KEY = newChannelKey();
const ROOM = "a".repeat(32);
const KEYS = { "0": KEY };
const T0 = Date.now() - 60 * 60_000;
const PICTURE = { name: "a.png", mime: "image/png", data: "iVBORw0KGgo=" };
const ids: Record<string, Identity> = {};
const wait = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

type Said = Partial<Message> & { from: string };
interface Logged {
  message: Message;
  row: CachedRow;
}

beforeAll(async () => {
  for (const name of ["me", "ana", "bot"]) ids[name] = await generateIdentity(name);
});

const seats = () => [
  { name: "me", pk: ids.me!.pk, owner: true, at: 0, active: true, kind: "human" },
  { name: "ana", pk: ids.ana!.pk, owner: false, at: 0, active: true, kind: "human" },
  { name: "bot", pk: ids.bot!.pk, owner: false, at: 0, active: true, kind: "agent", role: "lead" },
];

const deletes = (from: string, seq: number): Said => ({ from, kind: "event", body: `deleted #${seq}`, ev: { op: "msg.delete", seq } });
const edits = (from: string, seq: number, body: string): Said => ({ from, kind: "event", body: `edited #${seq}`, ev: { op: "msg.edit", seq, body } });

async function logOf(...said: Said[]): Promise<Logged[]> {
  return Promise.all(
    said.map(async (s, i) => {
      const seq = i + 1;
      const ts = T0 + seq * 1_000;
      const p = await sign(ids[s.from]!, { v: 1 as const, id: crypto.randomUUID(), ts, kind: "msg" as const, body: `line ${seq}`, ...s });
      const row = await packEnvelope(KEY, ROOM, 0, { seq, ts, e: 0, ...(await seal(KEY, ROOM, p)) });
      return { message: received(p, seq, ts, await verify(p)), row };
    }),
  );
}

function phone(head: number, offline = false) {
  const views: RoomView[] = [];
  const states: ChannelState[] = [];
  const lines: string[] = [];
  let on: (ev: unknown) => void = () => {};
  const pictures: unknown[] = [];
  const needs: NeedView[] = [];
  const locked = new Set<number>();
  const keyring = {
    call: async (_code: string, op: string, arg: unknown): Promise<unknown> => {
      if (op === "head") {
        if (offline) throw new Error("the relay can't be reached");
        return head;
      }
      if (op === "members") return seats();
      if (op === "image") {
        pictures.push(arg);
        return "picture";
      }
      return null;
    },
    openRows: async (_code: string, rows: CachedRow[]) => (await openRows(rows, ROOM, KEYS)).map((m, i) => (locked.has(rows[i]!.seq) ? { seq: rows[i]!.seq, unread: true, later: true } : m)),
    openKept: (_code: string, sealed: unknown) => openKept(sealed, ROOM, KEYS),
    keep: (_code: string, state: object) => packKept(KEY, ROOM, 0, state),
    follow: (_code: string, _since: number, next: (ev: unknown) => void): (() => void) => {
      on = next;
      return () => {};
    },
    presence: async () => null,
  } as unknown as Keyring;
  const seat = { code: "code", label: "me", idName: "me", name: "general", pk: ids.me!.pk, access: {} } as unknown as ChannelIdentityView;
  const room = new Room(keyring, seat, {
    emit: (view) => void views.push(view),
    lost: () => {},
    person: () => null,
    log: (line) => void lines.push(line),
    devices: () => {},
    needs: (state) => (states.push(state), needs),
  });
  return {
    room,
    lines,
    pictures,
    needs,
    start: async (kept?: unknown) => {
      await room.start(kept);
      on({ _tag: "Open" });
      await wait(90);
    },
    hears: async (...log: Logged[]) => {
      for (const l of log) on({ _tag: "Message", message: l.message, row: l.row });
      await wait(90);
    },
    tells: (ev: unknown) => on(ev),
    locks: (l: Logged) => {
      locked.add(l.message.seq);
      on({ _tag: "Unread", seq: l.message.seq, row: l.row, later: true });
    },
    unlocks: (l: Logged) => locked.delete(l.message.seq),
    view: () => views.at(-1)!,
    changed: () => views.flatMap((v) => v.changed),
    state: () => states.at(-1)!,
  };
}

async function onDisk(held: Held | null): Promise<string> {
  if (!held) throw new Error("nothing was kept");
  const resume = await openKept(held.resume, ROOM, KEYS);
  if (!resume) throw new Error("what was kept doesn't open");
  return JSON.stringify([resume, await openRows(held.rows, ROOM, KEYS)]);
}

const shown = (v: RoomView) => v.messages.map((m) => [m.seq, m.shown, m.deleted, m.edited]);

async function heard(...said: Said[]) {
  const log = await logOf(...said);
  const p = phone(log.length);
  await p.start();
  await p.hears(...log);
  return { ...p, log };
}

describe("a phone shows a message as it stands: deleted words are gone, edited ones are the new ones (#3991)", () => {
  test("in the conversation, in lists, in quotes, and in the lines other conversations remember", async () => {
    const p = await heard(
      { from: "ana", body: "the secret", imgs: [PICTURE] },
      { from: "ana", body: "the typo" },
      { from: "me", body: "what was that?", re: [1] },
      { from: "me", body: "which one?", re: [2] },
      { from: "ana", body: "the last secret" },
      edits("ana", 2, "the word"),
      deletes("ana", 1),
      deletes("ana", 5),
    );
    const v = p.view();
    expect(shown(v)).toEqual([
      [1, "", true, false],
      [2, "the word", false, true],
      [3, "what was that?", false, false],
      [4, "which one?", false, false],
      [5, "", true, false],
    ]);
    expect(v.messages[0]).toMatchObject({ body: "", plain: "", images: 0, deleted: true });
    expect(v.messages.slice(2, 4).map((m) => m.quote)).toEqual([
      { seq: 1, from: "ana", words: "", deleted: true },
      { seq: 2, from: "ana", words: "the word", deleted: false },
    ]);
    expect([v.last, v.latest, v.places[0]?.last].map((m) => [m?.seq, m?.deleted, m?.plain])).toEqual(Array(3).fill([5, true, ""]));
    expect(p.changed().map((m) => [m.seq, m.shown])).toEqual([
      [1, ""],
      [2, "the word"],
      [5, ""],
    ]);
    expect(JSON.stringify(v)).not.toMatch(/secret|typo/);
    expect(await p.room.image(1, 0)).toBeNull();
    expect(p.pictures).toEqual([]);
    p.room.stop();
  });

  test("only who wrote a message changes it", async () => {
    const p = await heard({ from: "ana", body: "hers", imgs: [PICTURE] }, edits("bot", 1, "his"), deletes("bot", 1));
    expect(shown(p.view())).toEqual([[1, "hers", false, false]]);
    expect(await p.room.image(1, 0)).toBe("picture");
    expect(await onDisk(await p.room.held())).toContain("hers");
    p.room.stop();
  });

  test("a deleted or edited report isn't read out as where things stand", async () => {
    const ask: Said = { from: "me", body: standAsk("#general"), to: ["bot"], dm: true };
    const report = (body: string, re: number): Said => ({ from: "bot", body, to: ["me"], dm: true, re: [re] });
    const said: Said[] = [ask, report("old report", 1), ask, report("new secret", 3)];
    const reported = async (...more: Said[]) => {
      const p = await heard(...said, ...more);
      p.room.stop();
      return [p.view().stand?.report?.lines.map((l) => l.text), p.view().stand?.asked];
    };
    expect(await reported()).toEqual([["new secret"], null]);
    expect(await reported(deletes("bot", 4))).toEqual([["old report"], null]);
    expect(await reported(edits("bot", 4, "new words"))).toEqual([["new words"], null]);
  });

  test("a message that opens after its deletion never shows its words", async () => {
    const log = await logOf({ from: "ana", body: "the secret" }, { from: "ana", body: "the typo" }, deletes("ana", 1), edits("ana", 2, "the word"));
    const p = phone(4);
    await p.start();
    p.locks(log[0]!);
    p.locks(log[1]!);
    await p.hears(log[2]!, log[3]!);
    await p.room.held();
    p.unlocks(log[0]!);
    p.unlocks(log[1]!);
    await p.hears(log[3]!);
    await wait(90);
    expect(shown(p.view())).toEqual([
      [1, "", true, false],
      [2, "the word", false, true],
    ]);
    expect(await onDisk(await p.room.held())).not.toMatch(/secret|typo/);
    p.room.stop();
  });
});

describe("what a phone keeps on its disk holds no deleted words (#3991)", () => {
  const said = (): Said[] => [
    { from: "ana", body: "the secret", imgs: [PICTURE] },
    { from: "ana", body: "the typo" },
    edits("ana", 1, "another secret"),
    edits("ana", 2, "a second typo"),
    edits("ana", 2, "the word"),
    deletes("ana", 1),
    { from: "bot", body: "hello" },
  ];

  test("neither the message, its picture nor its earlier edits, and a restart without a connection shows the same", async () => {
    const first = await heard(...said());
    const held = await first.room.held();
    first.room.stop();
    const disk = await onDisk(held);
    expect(disk).not.toMatch(/secret|typo|iVBOR/);
    expect(disk).toContain("the word");

    const next = phone(7, true);
    await next.room.start(held);
    await wait(90);
    next.room.stop();
    expect(next.lines).toEqual([]);
    expect(shown(next.view())).toEqual(shown(first.view()));
    expect(next.view().messages).toEqual(first.view().messages);
  });

  test("a phone that started from it keeps its history again, still without the words", async () => {
    const first = await heard(...said());
    const held = await first.room.held();
    first.room.stop();
    const next = phone(7);
    await next.start(held);
    const again = await next.room.held();
    next.room.stop();
    expect(again?.rows.map((r) => r.seq)).toEqual(held!.rows.map((r) => r.seq));
    expect(await onDisk(again)).not.toMatch(/secret|typo/);
  });

  test("a deletion that comes after the history was kept takes the words out of it", async () => {
    const log = await logOf({ from: "ana", body: "the secret" }, deletes("ana", 1));
    const p = phone(2);
    await p.start();
    await p.hears(log[0]!);
    expect(await onDisk(await p.room.held())).toContain("secret");
    await p.hears(log[1]!);
    expect(await onDisk(await p.room.held())).not.toContain("secret");
    p.room.stop();
  });

  test("an answer that was deleted or edited still decides what it decided", async () => {
    for (const change of [deletes("me", 2), edits("me", 2, "Thursday")]) {
      const first = await heard(
        { from: "bot", kind: "ask", body: "Which day?", to: ["me"], choices: ["Tuesday", "Thursday"], esc: true },
        { from: "me", body: "Tuesday", to: ["bot"], re: [1] },
        change,
      );
      const held = await first.room.held();
      first.room.stop();
      const next = phone(3);
      await next.start(held);
      next.room.stop();
      expect(next.view().messages[0]?.chosen).toEqual({ choice: "Tuesday", by: "me", seq: 2 });
      expect(next.view().messages).toEqual(first.view().messages);
      expect(next.state().openAsks).toEqual(first.state().openAsks);
    }
  });

  test("an answer whose new words name a choice still decides nothing", async () => {
    const question: Said = { from: "bot", kind: "ask", body: "Which day?", to: ["me"], choices: ["Tuesday", "Thursday"], esc: true };
    const first = await heard(question, { from: "me", body: "not sure yet", to: ["bot"], re: [1] }, edits("me", 2, "Tuesday"));
    const held = await first.room.held();
    first.room.stop();
    const next = phone(3);
    await next.start(held);
    next.room.stop();
    expect(next.view().messages[0]?.chosen).toBeNull();
    expect(next.view().messages).toEqual(first.view().messages);
  });

  test("kept words that don't read as messages load the history from the relay again", async () => {
    const first = await heard(...said());
    const held = await first.room.held();
    first.room.stop();
    const resume = (await openKept(held!.resume, ROOM, KEYS)) as { words: object[] };
    for (const words of [[{ seq: 1 }], [{ ...resume.words[0], seq: 99 }], "nonsense"]) {
      const next = phone(7);
      await next.start({ ...held, resume: await packKept(KEY, ROOM, 0, { ...resume, words }) });
      next.room.stop();
      expect(next.lines).toEqual(["a channel's kept history didn't open, so it loads from the relay again"]);
    }
  });
});

describe("no way round it: old words stay nowhere (#3991)", () => {
  const disk = async (room: Room): Promise<string> => onDisk(await room.held());

  test("a save in the moment between a deletion and its showing holds no words, and neither does the next", async () => {
    const log = await logOf({ from: "ana", body: "the typo" }, edits("ana", 1, "the secret"), deletes("ana", 1));
    const p = phone(3);
    await p.start();
    await p.hears(log[0]!, log[1]!);
    expect(await disk(p.room)).toContain("the secret");
    p.tells({ _tag: "Message", message: log[2]!.message, row: log[2]!.row });
    expect(await disk(p.room)).not.toMatch(/secret|typo/);
    await wait(90);
    expect(await disk(p.room)).not.toMatch(/secret|typo/);
    expect(p.room.shown()?.messages[0]?.deleted).toBe(true);
    p.room.stop();
  });

  test("a deletion that swaps with an edit isn't taken for the same history", async () => {
    const log = await logOf({ from: "ana", body: "the secret" }, { from: "ana", body: "the typo" }, edits("ana", 2, "the word"), deletes("ana", 1));
    const p = phone(4);
    await p.start();
    await p.hears(log[0]!, log[1]!, log[2]!);
    const before = p.room.changes();
    await p.hears(log[3]!);
    expect(p.room.changes()).not.toBe(before);
    p.room.stop();
  });

  test("the folded part of a long history holds none either", async () => {
    const lines = (n: number): Said[] => Array.from({ length: n }, (_, i) => ({ from: "bot", body: `more ${i}` }));
    const [deleted, edited, head] = await Promise.all([
      heard({ from: "ana", body: "the typo" }, edits("ana", 1, "the secret"), deletes("ana", 1), ...lines(399)),
      heard({ from: "ana", body: "the typo" }, edits("ana", 1, "the secret"), edits("ana", 1, "the word"), ...lines(399)),
      heard({ from: "ana", body: "the secret", to: ["bot"] }, { from: "ana", body: "the typo", to: ["bot"] }, deletes("ana", 1), edits("ana", 2, "the word"), ...lines(399)),
    ]);
    for (const p of [deleted, edited, head]) {
      expect(await disk(p.room)).not.toMatch(/the secret|the typo/);
      p.room.stop();
    }
    const held = await edited.room.held();
    const next = phone(402);
    await next.start(held);
    next.room.stop();
    expect(next.state().edits.get(1)).toMatchObject({ body: "the word", seq: 3 });
    expect(next.state().deleted).toEqual(edited.state().deleted);
  });

  test("the first words of a named question stay gone when its edit is long past", async () => {
    const log = await logOf(
      { from: "ana", body: "the secret" },
      { from: "ana", kind: "event", body: "named #1", ev: { op: "ask.name", ask: 1, name: "a goal" } },
      edits("ana", 1, "the word"),
      ...Array.from({ length: 7_000 }, (_, i): Said => ({ from: "bot", body: `more ${i}` })),
    );
    const p = phone(log.length);
    await p.start();
    await p.hears(...log.slice(0, 3));
    expect(await disk(p.room)).not.toContain("the secret");
    for (let at = 3; at < log.length; at += 1_000) await p.hears(...log.slice(at, at + 1_000));
    p.room.stop();
    expect(p.state().edits.has(1)).toBe(false);
    expect(p.state().askHeads.get(1)).toMatchObject({ goal: "a goal", words: "the word" });
    expect(await disk(p.room)).not.toContain("the secret");
  }, 30_000);

  test("a change is kept at once, also while the connection is down", async () => {
    const log = await logOf({ from: "ana", body: "the secret" }, deletes("ana", 1));
    const p = phone(2);
    await p.start();
    await p.hears(log[0]!);
    const done: string[] = [];
    const keeping = new Keeping(10_000, { forget: () => void done.push("forget"), save: async () => void done.push((await disk(p.room)).includes("secret") ? "words" : "clean") });
    keeping.shown("c", p.room.changes(), true);
    p.tells({ _tag: "Message", message: log[1]!.message, row: log[1]!.row });
    p.tells({ _tag: "Down", reason: "gone" });
    await wait(90);
    expect(p.view().connection).toBe("reconnecting");
    expect(p.changed()).toMatchObject([{ seq: 1, deleted: true, body: "" }]);
    keeping.shown("c", p.room.changes(), false);
    expect(done).toEqual(["forget"]);
    await wait(50);
    expect(done).toEqual(["forget", "clean"]);
    keeping.clear();
    p.room.stop();
  });

  test("an app hears of a deleted or edited message that the engine no longer holds", async () => {
    const more = Array.from({ length: 1_880 }, (_, i): Said => ({ from: "bot", body: `more ${i}` }));
    const log = await logOf({ from: "ana", body: "the secret" }, { from: "ana", body: "the typo" }, ...more, deletes("ana", 1), edits("ana", 2, "the word"));
    const p = phone(log.length);
    await p.start();
    await p.hears(...log.slice(0, -2));
    await p.hears(...log.slice(-2));
    expect((p.room as unknown as { messages: Message[] }).messages[0]!.seq).toBeGreaterThan(2);
    expect(p.changed()).toEqual([
      { seq: 1, deleted: true, body: "", shown: "", plain: "" },
      { seq: 2, deleted: false, body: "the word", shown: "the word", plain: "the word" },
    ]);
    p.room.stop();
  }, 20_000);

  test("each change is told once, and all of them again when a view didn't reach the app", async () => {
    const log = await logOf({ from: "ana", body: "the typo" }, edits("ana", 1, "the word"), { from: "ana", body: "hello" }, edits("ana", 1, "a better word"), deletes("ana", 3), deletes("ana", 1), {
      from: "ana",
      body: "bye",
    });
    const p = phone(log.length);
    await p.start();
    for (const l of log) await p.hears(l);
    const told = () => p.changed().map((c) => [c.seq, c.shown]);
    const once = [
      [1, "the word"],
      [1, "a better word"],
      [3, ""],
      [1, ""],
    ];
    expect(told()).toEqual(once);
    p.room.tellAgain();
    p.tells({ _tag: "Down", reason: "gone" });
    await wait(90);
    expect(told()).toEqual([...once, [1, ""], [3, ""]]);
    p.room.stop();
  });

  test("a number that somebody made up never stands in a view", async () => {
    const big = 2 ** 31;
    const log = await logOf(
      { from: "me", kind: "event", body: "added", ev: { op: "task.add", title: "Fix it" } },
      { from: "ana", body: "about the task", task: 1 },
      { from: "ana", body: "about nothing", task: big },
      { from: "me", body: standAsk("#general"), to: ["bot"], dm: true },
      { from: "bot", body: `T1 is done, see #2\nT${big} waits, see #${big}\nT${"9".repeat(400)} too, see #${"9".repeat(400)}\nsee #0`, to: ["me"], dm: true, re: [4] },
    );
    const p = phone(log.length);
    const permission = (id: string, task: number): NeedView => ({
      kind: "permission",
      id,
      from: "bot",
      at: 1,
      title: "run",
      summary: null,
      code: "abcde",
      cwd: null,
      canAllow: true,
      allower: null,
      expiresAt: null,
      task,
    });
    p.needs.push(permission("a", 1), permission("b", big));
    await p.start();
    await p.hears(...log);
    p.room.stop();
    const all = p.view();
    const inTask = phone(log.length);
    await inTask.start();
    await inTask.hears(...log);
    inTask.room.open("task:1");
    await wait(90);
    inTask.room.stop();
    expect(inTask.view().messages.map((m) => [m.seq, m.task])).toContainEqual([2, 1]);
    expect(all.messages.map((m) => [m.seq, m.task])).toContainEqual([3, null]);
    expect(all.needs.map((n) => n.kind === "permission" && n.task)).toEqual([1, null]);
    expect(all.stand?.report?.lines.map((l) => [l.task, l.seq])).toEqual([
      [1, 2],
      [null, null],
      [null, null],
      [null, null],
    ]);
  });

  test("an app hears of them again from an engine that started anew with the kept history", async () => {
    const more = Array.from({ length: 450 }, (_, i): Said => ({ from: "bot", body: `more ${i}` }));
    const log = await logOf({ from: "ana", body: "the secret" }, { from: "ana", body: "the typo" }, ...more, deletes("ana", 1), edits("ana", 2, "the word"));
    const before = phone(log.length - 2);
    await before.start();
    await before.hears(...log.slice(0, -2));
    const held = await before.room.held();
    before.room.stop();
    const next = phone(log.length);
    await next.start(held);
    await next.hears(...log.slice(-2));
    next.room.stop();
    expect((next.room as unknown as { messages: Message[] }).messages[0]!.seq).toBeGreaterThan(2);
    expect(next.changed().map((c) => [c.seq, c.shown])).toEqual([
      [1, ""],
      [2, "the word"],
    ]);
  });

  test("a deleted answer to several questions still decides each of them", async () => {
    const question = (...choices: string[]): Said => ({ from: "bot", kind: "ask", body: "Which?", to: ["me"], choices, esc: true });
    for (const [body, one, other] of [
      ["A", ["A. Red", "B. Blue"], ["A", "B"]],
      ["A: the secret", ["A. Red", "B. Blue"], ["A) One", "B) Two"]],
      ["B. Blue", ["A. Red", "B. Blue"], ["A) One", "B) Two"]],
      ["A. the secret", ["A. Red", "B. Blue"], ["keep", "drop"]],
      ["A: the secret", ["A. Red", "A. Blue"], ["A. Blue", "A. Red"]],
    ] as const) {
      const first = await heard(question(...one), question(...other), { from: "me", body, to: ["bot"], re: [1, 2] }, deletes("me", 3));
      const held = await first.room.held();
      first.room.stop();
      const next = phone(4);
      await next.start(held);
      next.room.stop();
      const chosen = (p: { view(): RoomView }) =>
        p
          .view()
          .messages.slice(0, 2)
          .map((m) => m.chosen?.choice);
      expect(chosen(first)[0]).toBeDefined();
      expect(chosen(next)).toEqual(chosen(first));
      expect(await onDisk(held)).not.toContain("the secret");
    }
  });

  test("a deleted answer chooses nothing, whatever the choices are called", async () => {
    const first = await heard(
      { from: "bot", kind: "ask", body: "Which?", to: ["me"], choices: ["[deleted]", "keep"], esc: true },
      { from: "me", body: "unsure", to: ["bot"], re: [1] },
      deletes("me", 2),
    );
    const held = await first.room.held();
    first.room.stop();
    const next = phone(3);
    await next.start(held);
    next.room.stop();
    expect([first, next].map((p) => p.view().messages[0]?.chosen)).toEqual([null, null]);
  });
});

describe("when a phone renews what it keeps (#3991)", () => {
  const keeps = (every: number, save: (n: number, stands: () => boolean) => Promise<void> = async () => {}) => {
    const done: string[] = [];
    let n = 0;
    const keeping = new Keeping(every, {
      forget: () => void done.push("forget"),
      save: async (_code, stands) => {
        const mine = ++n;
        await save(mine, stands);
        if (stands()) done.push(`save ${mine}`);
      },
    });
    return { keeping, done };
  };

  test("the old copy goes first at a deletion or an edit, and a new line waits for the next round", async () => {
    const { keeping, done } = keeps(80);
    keeping.shown("c", NO_CHANGES, true);
    keeping.shown("c", NO_CHANGES, true);
    await wait(10);
    expect(done).toEqual([]);
    keeping.shown("c", "one", true);
    expect(done).toEqual(["forget"]);
    await wait(10);
    expect(done).toEqual(["forget", "save 1"]);
    keeping.shown("c", "one", true);
    await wait(10);
    expect(done).toEqual(["forget", "save 1"]);
    await wait(120);
    expect(done).toEqual(["forget", "save 1", "save 2"]);
  });

  test("without a connection only a change is kept", async () => {
    const { keeping, done } = keeps(10);
    keeping.shown("c", NO_CHANGES, false);
    await wait(40);
    expect(done).toEqual([]);
    keeping.shown("c", "one", false);
    await wait(40);
    expect(done).toEqual(["forget", "save 1"]);
  });

  test("a save that began before a change never lands after it, also when the new one fails", async () => {
    const { keeping, done } = keeps(1, async (n) => {
      await wait(n === 1 ? 50 : 0);
      if (n === 2) throw new Error("no room on the disk");
    });
    keeping.shown("c", NO_CHANGES, true);
    await wait(15);
    keeping.shown("c", "one", true);
    await wait(100);
    expect(done).toEqual(["forget"]);
    keeping.shown("c", "two", true);
    await wait(20);
    expect(done).toEqual(["forget", "forget", "save 3"]);
  });

  test("a channel that is gone is kept no more, also when its save is running", async () => {
    const { keeping, done } = keeps(1, () => wait(30));
    keeping.shown("c", NO_CHANGES, true);
    await wait(15);
    keeping.drop("c");
    keeping.shown("d", NO_CHANGES, true);
    keeping.clear();
    await wait(60);
    expect(done).toEqual([]);
  });

  test("what a version before this one kept is thrown away at the start, and what this one kept is not", async () => {
    expect([null, { view: {} }, { v: 1, view: {} }, asKeptNow({ view: {} })].map(keptNow)).toEqual([false, false, false, true]);
    const entry = "../ios/engine/main.ts";
    await import(entry);
    const { kiwi } = globalThis as unknown as { kiwi: { ask(json: string): Promise<string>; listen(next: (p: Push) => void): void } };
    const pushes: Push[] = [];
    kiwi.listen((p) => pushes.push(p));
    const saved = { relay: "http://127.0.0.1:9", person: null, seats: [] };
    await kiwi.ask(JSON.stringify({ op: "start", saved, kept: { old: { view: {} }, now: asKeptNow({ view: {} }) } }));
    expect(pushes.filter((p) => p.type === "forget")).toEqual([{ type: "forget", code: "old" }]);
  });
});
