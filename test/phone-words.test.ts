import { beforeAll, describe, expect, test } from "bun:test";
import { openKept, openRows, packEnvelope, packKept, type CachedRow } from "@kiwi/core/cache-row.ts";
import { received } from "@kiwi/core/client/history.ts";
import { newChannelKey, seal } from "@kiwi/core/crypto.ts";
import { generateIdentity, sign, verify, type Identity } from "@kiwi/core/identity.ts";
import type { Message } from "@kiwi/core/protocol.ts";
import type { ChannelState } from "@kiwi/core/state.ts";

import type { ChannelIdentityView } from "../desktop/src/bridge.ts";
import type { Keyring } from "../desktop/src/keyring.ts";
import { Keeping } from "../ios/engine/keeping.ts";
import { Room, type Held } from "../ios/engine/room.ts";
import { standAsk } from "../ios/engine/stand.ts";
import type { RoomView } from "../ios/engine/wire.ts";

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
    needs: (state) => (states.push(state), []),
  });
  return {
    room,
    lines,
    pictures,
    start: async (kept?: unknown) => {
      await room.start(kept);
      on({ _tag: "Open" });
      await wait(90);
    },
    hears: async (...log: Logged[]) => {
      for (const l of log) on({ _tag: "Message", message: l.message, row: l.row });
      await wait(90);
    },
    locks: (l: Logged) => {
      locked.add(l.message.seq);
      on({ _tag: "Unread", seq: l.message.seq, row: l.row, later: true });
    },
    unlocks: (l: Logged) => locked.delete(l.message.seq),
    view: () => views.at(-1)!,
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
    expect(v.changed.map((m) => [m.seq, m.shown])).toEqual([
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
      expect(next.view().messages[0]?.chosen).toEqual({ choice: "Tuesday", by: "me" });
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

describe("when a phone renews what it keeps (#3991)", () => {
  const view = (n: number, ...changed: { seq: number; deleted: boolean; body: string }[]) => ({ code: "c", n, changed }) as unknown as RoomView & { n: number };
  const gone = { seq: 1, deleted: true, body: "" };

  test("a deletion or an edit at once, a new line with the next round", async () => {
    const saved: number[] = [];
    const keeping = new Keeping<RoomView & { n: number }>(80, async (v) => void saved.push(v.n));
    keeping.shown(view(1));
    keeping.shown(view(2));
    await wait(10);
    expect(saved).toEqual([]);
    keeping.shown(view(3, gone));
    await wait(10);
    expect(saved).toEqual([3]);
    keeping.shown(view(4, gone));
    await wait(10);
    expect(saved).toEqual([3]);
    keeping.shown(view(5, gone, { seq: 2, deleted: false, body: "new" }));
    await wait(10);
    expect(saved).toEqual([3, 5]);
    await wait(120);
    expect(saved).toEqual([3, 5]);
    keeping.shown(view(6, gone, { seq: 2, deleted: false, body: "new" }));
    await wait(120);
    expect(saved).toEqual([3, 5, 6]);
  });

  test("an older save that is still running never lands after the one without the words, and one that fails stops nothing", async () => {
    const landed: number[] = [];
    const keeping = new Keeping<RoomView & { n: number }>(1, async (v) => {
      await wait(v.n === 1 ? 50 : 0);
      if (v.n === 2) throw new Error("no room on the disk");
      landed.push(v.n);
    });
    keeping.shown(view(1));
    await wait(10);
    keeping.shown(view(2, gone));
    keeping.shown(view(3, gone, { seq: 2, deleted: true, body: "" }));
    await wait(100);
    expect(landed).toEqual([1, 3]);
  });

  test("a channel that is gone is kept no more", async () => {
    const saved: number[] = [];
    const keeping = new Keeping<RoomView & { n: number }>(20, async (v) => void saved.push(v.n));
    keeping.shown(view(1));
    keeping.drop("c");
    keeping.shown(view(2));
    keeping.clear();
    await wait(50);
    expect(saved).toEqual([]);
  });
});
