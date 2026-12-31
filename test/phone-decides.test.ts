import { afterEach, describe, expect, test } from "bun:test";

import type { SendOptions } from "@kiwi/core/client.ts";
import { NUMBERED_OPS, type Event, type Message } from "@kiwi/core/protocol.ts";
import { fold, type Roster } from "@kiwi/core/state.ts";
import { seenBy } from "@kiwi/core/state/assignments.ts";

import type { ChannelIdentityView } from "../desktop/src/bridge.ts";
import type { Keyring } from "../desktop/src/keyring.ts";
import { ChangedError } from "../ios/engine/decide.ts";
import { Room, SentError } from "../ios/engine/room.ts";
import type { PressView, RoomView, ShownView } from "../ios/engine/wire.ts";

const T0 = 1_760_000_000_000;
const TASK = 2;
const FIRST = "a".repeat(40);
const SECOND = "b".repeat(40);
const LONG_ENOUGH = 1_000;
const PLACE = { computer: "laptop", path: "/w/one", branch: null, head: FIRST };
const wait = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
const agent = (name: string, display: string) => ({ name, pk: `pk-${name}`, owner: false, at: 0, active: true, kind: "agent" as const, display });
const people: Roster = [
  { name: "jow", pk: "pk-jow", owner: true, at: 0, active: true, kind: "human" },
  { ...agent("owl", "Lead"), role: "lead" },
  agent("win", "Windows Builder"),
  agent("mac", "Mac Builder"),
];

let open: Room[] = [];
afterEach(() => {
  for (const room of open) room.stop();
  open = [];
});

async function phone(numbered: boolean) {
  const log: Message[] = [];
  const views: RoomView[] = [];
  let hear: (ev: unknown) => void = () => {};
  let before: (() => void) | null = null;
  let silent = false;
  let clock = 5_000;

  const say = (from: string, more: Partial<Message>): number => {
    const seq = log.length + 1;
    const m: Message = { v: 1, id: `m${seq}`, seq, ts: T0 + seq * 1_000, rts: T0 + seq * 1_000, from, pk: `pk-${from}`, sig: "", sigOk: true, kind: "msg", body: "", ops: NUMBERED_OPS, ...more };
    log.push(m);
    hear({ _tag: "Message", message: m, row: null });
    return seq;
  };
  const event = (from: string, ev: Event): number => say(from, { kind: "event", ev });
  const task = () => fold(log, people, log.length).tasks.get(TASK)!;

  const keyring = {
    call: async (_code: string, op: string, ...args: unknown[]): Promise<unknown> => {
      if (op === "head") return 0;
      if (op === "members") return people;
      if (op !== "send") return null;
      before?.();
      before = null;
      const { kind = "msg", ev, to } = args[1] as SendOptions;
      if (silent) return log.length + 1;
      return say("jow", { kind, body: args[0] as string, ...(ev ? { ev } : {}), ...(to ? { to } : {}) });
    },
    follow: (_code: string, _since: number, on: (ev: unknown) => void): (() => void) => {
      hear = on;
      return () => {};
    },
    presence: async () => null,
  } as unknown as Keyring;
  const seat = { code: "code", label: "jow", idName: "jow", name: "general", pk: "pk-jow", access: { ownerPk: "pk-jow" } } as unknown as ChannelIdentityView;
  const room = new Room(keyring, seat, { emit: (view) => void views.push(view), lost: () => {}, person: () => null, log: () => {}, devices: () => {}, confirmMs: 300 });
  open.push(room);
  await room.start();

  const review = (who: string, at: string): void => {
    const held = numbered ? { on: event(who, { op: "task.hold", task: TASK, on: task().assigned?.seq ?? TASK, hold: `hold-${who}-1`, place: PLACE }) } : {};
    event(who, { op: "task.update", task: TASK, state: "review", at, ...held });
  };
  const given = (): void => {
    const state = fold(log, people, log.length);
    event("owl", { op: "task.update", task: TASK, owner: "mac", ...(state.numbered === null ? {} : { seen: seenBy(state.numbered, task()) }) });
  };
  event("jow", { op: "numbered.set", on: numbered });
  event("owl", { op: "task.add", title: "Fix the tray", owner: "win", review: "jow" });
  review("win", FIRST);
  await wait(100);

  const card = () => views.at(-1)!.reviews.find((r) => r.task === TASK);
  const shows = (on: ShownView = card()!.on, name = "thread"): void => room.card({ card: name, task: TASK, on, visible: true, at: clock });
  const finger = (on: ShownView = card()!.on, name = "thread"): PressView => ({ card: name, on, at: clock });
  shows();

  return {
    room,
    task,
    given,
    card,
    shows,
    finger,
    hides: (name = "thread", noticedAfter = 0) => room.card({ card: name, task: TASK, on: card()!.on, visible: false, at: clock - noticedAfter }),
    passes: (ms: number) => void (clock += ms),
    movedToMac: async () => {
      given();
      review("mac", SECOND);
      await wait(60);
    },
    again: async () => {
      event("jow", { op: "task.update", task: TASK, state: "doing", verdict: "rejected", round: 1, at: FIRST });
      review("win", SECOND);
      await wait(60);
    },
    crossing: () => {
      given();
      review("mac", SECOND);
    },
    deleted: () => void event("jow", { op: "task.delete", task: TASK, seen: seenBy(fold(log, people, log.length).numbered!, task()), round: 1, at: FIRST }),
    unnumbered: () => void event("jow", { op: "numbered.set", on: false }),
    drawn: () => wait(60),
    justBefore: (happens: () => void) => void (before = happens),
    unheard: () => void (silent = true),
    decisions: () => log.filter((m) => m.from === "jow" && m.ev?.op === "task.update" && m.ev.note !== undefined),
    summaries: () => log.filter((m) => m.kind === "done"),
  };
}

type CardStep = { card: string; round: number; after: number } & ({ op: "card"; visible: boolean } | { op: "approve"; news: string | null });
const CARDS: CardStep[] = await Bun.file(new URL("./fixtures/phone-cards.json", import.meta.url)).json();

type Phone = Awaited<ReturnType<typeof phone>>;

interface Decision {
  name: string;
  press: (p: Phone, finger?: PressView) => Promise<number>;
  verdict: "approved" | "rejected";
}
const DECISIONS: Decision[] = [
  { name: "approve", press: (p, finger = p.finger()) => p.room.approve(TASK, finger), verdict: "approved" },
  { name: "send back", press: (p, finger = p.finger()) => p.room.sendBack(TASK, "add a test", finger), verdict: "rejected" },
];

const refusedBy = (press: Promise<number>): Promise<unknown> =>
  press.then(
    () => null,
    (e: unknown) => e,
  );

async function changed(press: Promise<number>) {
  const e = await refusedBy(press);
  if (!(e instanceof ChangedError)) throw new Error(`not refused as changed: ${String(e)}`);
  return e;
}

const TO_MAC = [
  { kind: "owner" as const, name: "Mac Builder" },
  { kind: "round" as const, round: 2, at: SECOND },
];
const NEW_AT_WIN = [{ kind: "new" as const, name: "Windows Builder", round: 1, at: FIRST }];

describe("a phone's decision counts for what the phone showed (T1450)", () => {
  test("a review carries its owner, the round and its commit", async () => {
    const p = await phone(true);
    expect(p.card()).toMatchObject({ owner: "win", on: { round: 1, at: FIRST } });
    expect(p.card()?.on.seen).toBeGreaterThan(0);
  });

  for (const d of DECISIONS) {
    test(`${d.name}: what was shown goes with it, and it counts`, async () => {
      const p = await phone(true);
      p.passes(LONG_ENOUGH);
      const { seen } = p.card()!.on;
      expect(seen).toBeGreaterThan(0);
      await d.press(p);
      expect(p.decisions()).toHaveLength(1);
      expect(p.decisions()[0]?.ev).toMatchObject({ verdict: d.verdict, seen, round: 1, at: FIRST });
      expect(p.task().rounds[0]?.result.kind).toBe(d.verdict);
    });

    test(`${d.name}: on something that changed, nothing is sent, and the next press counts once the new round was up for a second`, async () => {
      const p = await phone(true);
      p.passes(LONG_ENOUGH);
      const old = p.finger();
      await p.movedToMac();
      const { changed: news, message } = await changed(d.press(p, old));
      expect(news).toEqual({ task: TASK, sent: false, news: TO_MAC, shown: p.card()!.on });
      expect(message).toBe(`Nothing was sent. T2 was reassigned and is now with Mac Builder. T2 is now in round 2 at ${SECOND}. Check it and press again.`);
      p.shows();
      p.passes(LONG_ENOUGH - 1);
      expect((await changed(d.press(p))).changed.news).toEqual(TO_MAC);
      expect(p.decisions()).toEqual([]);
      p.passes(1);
      await d.press(p);
      expect(p.task().rounds[1]?.result.kind).toBe(d.verdict);
    });

    test(`${d.name}: a round that opened while its card was off the screen has to be seen first`, async () => {
      const p = await phone(true);
      p.passes(LONG_ENOUGH);
      p.hides();
      await p.movedToMac();
      p.passes(60_000);
      p.shows();
      const { changed: news } = await changed(d.press(p));
      expect(news.news).toEqual(TO_MAC);
      expect(p.decisions()).toEqual([]);
      p.passes(LONG_ENOUGH);
      await d.press(p);
      expect(p.task().rounds[1]?.result.kind).toBe(d.verdict);
    });

    test(`${d.name}: a finger that was down before the change means the old round, however long it stays down`, async () => {
      const p = await phone(true);
      p.passes(LONG_ENOUGH);
      const down = p.finger();
      await p.movedToMac();
      p.shows();
      p.passes(LONG_ENOUGH * 5);
      expect((await changed(d.press(p, down))).changed.news).toEqual(TO_MAC);
      expect(p.decisions()).toEqual([]);
    });

    test(`${d.name}: a change that crosses it on the way is refused by the channel, and the phone names it`, async () => {
      const p = await phone(true);
      p.passes(LONG_ENOUGH);
      p.justBefore(p.crossing);
      const { changed: news, message } = await changed(d.press(p));
      expect(news.sent).toBe(true);
      expect(message).toStartWith("It was sent, but the channel refused it. T2 was reassigned");
      expect(p.task().state).toBe("review");
      await wait(100);
      expect(p.summaries()).toEqual([]);
      expect((await changed(d.press(p))).changed.sent).toBe(false);
      p.shows();
      p.passes(LONG_ENOUGH);
      await d.press(p);
      expect(p.task().rounds[1]?.result.kind).toBe(d.verdict);
    });

    test(`${d.name}: a review that closed says so, and the round that opens after it is named before anything counts`, async () => {
      const p = await phone(true);
      p.passes(LONG_ENOUGH);
      const old = p.finger();
      p.given();
      await p.drawn();
      const { changed: news } = await changed(d.press(p, old));
      expect(news.news).toEqual([{ kind: "owner", name: "Mac Builder" }, { kind: "noRound" }]);
      expect(news.shown).toBeNull();
      await p.movedToMac();
      const { changed: next } = await changed(d.press(p, old));
      expect(next.news).toEqual(TO_MAC);
      expect(p.decisions()).toEqual([]);
    });

    test(`${d.name}: a review that just appeared has to be seen first, and the refusal names who, round and commit`, async () => {
      const p = await phone(true);
      const { changed: news, message } = await changed(d.press(p));
      expect(news.news).toEqual(NEW_AT_WIN);
      expect(message).toBe(`Nothing was sent. T2 has only just appeared here: Windows Builder, round 1 at ${FIRST}. Check it and press again.`);
      p.passes(LONG_ENOUGH);
      await d.press(p);
      expect(p.task().rounds[0]?.result.kind).toBe(d.verdict);
    });

    test(`${d.name}: presses never stand in for a card that wasn't on the screen`, async () => {
      const p = await phone(true);
      p.passes(LONG_ENOUGH - 1);
      p.hides();
      await changed(d.press(p));
      p.passes(LONG_ENOUGH * 9);
      await changed(d.press(p));
      p.shows();
      await changed(d.press(p));
      p.passes(LONG_ENOUGH - 1);
      await changed(d.press(p));
      expect(p.decisions()).toEqual([]);
      p.passes(1);
      await d.press(p);
      expect(p.task().rounds[0]?.result.kind).toBe(d.verdict);
    });

    test(`${d.name}: a finger that was down too early stays too early, also when it is heard late`, async () => {
      const p = await phone(true);
      p.passes(LONG_ENOUGH - 100);
      const early = p.finger();
      p.passes(200);
      p.hides();
      await changed(d.press(p, early));
      expect(p.decisions()).toEqual([]);
      await d.press(p);
      expect(p.task().rounds[0]?.result.kind).toBe(d.verdict);
    });

    test(`${d.name}: a card that says again that it is on the screen keeps its time`, async () => {
      const p = await phone(true);
      p.passes(LONG_ENOUGH - 1);
      p.shows();
      p.passes(1);
      await d.press(p);
      expect(p.task().rounds[0]?.result.kind).toBe(d.verdict);
    });

    test(`${d.name}: without numbering it goes out as before, at once, for the round the card showed`, async () => {
      const p = await phone(false);
      expect(p.card()!.on).toEqual({ seen: null, round: 1, at: FIRST });
      await d.press(p);
      expect(p.decisions()[0]?.ev).toMatchObject({ verdict: d.verdict, round: 1, at: FIRST });
      expect(p.decisions()[0]?.ev).not.toHaveProperty("seen");
      expect(p.task().rounds[0]?.result.kind).toBe(d.verdict);
    });

    test(`${d.name}: without numbering too, an old card never decides a new round`, async () => {
      const p = await phone(false);
      const old = p.finger();
      await p.again();
      const sent = p.decisions().length;
      const { changed: news } = await changed(d.press(p, old));
      expect(news).toEqual({ task: TASK, sent: false, news: [{ kind: "round", round: 2, at: SECOND }], shown: { seen: null, round: 2, at: SECOND } });
      expect(p.decisions()).toHaveLength(sent);
      await d.press(p);
      expect(p.task().rounds[1]?.result.kind).toBe(d.verdict);
    });

    test(`${d.name}: no answer from the channel, and a refusal for another reason, come as facts the phone has words for`, async () => {
      const p = await phone(true);
      p.passes(LONG_ENOUGH);
      p.unheard();
      const late = await refusedBy(d.press(p));
      expect(late).toBeInstanceOf(SentError);
      expect((late as SentError).unsure).toEqual({ task: TASK, verdict: d.verdict, outcome: "late" });

      const q = await phone(true);
      q.passes(LONG_ENOUGH);
      q.justBefore(q.deleted);
      const refused = await refusedBy(d.press(q));
      expect(refused).toBeInstanceOf(SentError);
      expect((refused as SentError).unsure).toEqual({ task: TASK, verdict: d.verdict, outcome: "refused" });
    });
  }

  test("what was read on one card counts on another one", async () => {
    const p = await phone(true);
    p.passes(LONG_ENOUGH);
    p.hides();
    p.shows(undefined, "needs");
    await p.room.approve(TASK, p.finger(undefined, "needs"));
    expect(p.task().state).toBe("done");
  });

  test("two cards with one name are two cards", async () => {
    const p = await phone(true);
    p.passes(LONG_ENOUGH - 1);
    p.room.card({ card: "thread", task: TASK + 40, on: { seen: 1, round: 1, at: SECOND }, visible: true, at: 5_000 });
    p.room.card({ card: "thread", task: TASK + 40, on: { seen: 1, round: 1, at: SECOND }, visible: false, at: 5_000 });
    p.passes(1);
    await p.room.approve(TASK, p.finger());
    expect(p.task().state).toBe("done");
  });

  test("what both apps report in their own tests goes through the rule", async () => {
    const p = await phone(true);
    p.hides();
    const rounds = [p.card()!.on];
    for (const step of CARDS) {
      p.passes(step.after);
      const on = rounds[step.round - 1]!;
      if (step.op === "card") {
        p.room.card({ card: step.card, task: TASK, on, visible: step.visible, at: p.finger().at });
        continue;
      }
      if (step.news === "round") {
        await p.again();
        rounds.push(p.card()!.on);
      }
      const press = p.room.approve(TASK, p.finger(on, step.card));
      if (step.news === null) await press;
      else expect((await changed(press)).changed.news).toMatchObject([{ kind: step.news }]);
    }
    expect(p.decisions().at(-1)?.ev).toMatchObject({ verdict: "approved", round: 2, at: SECOND });
    expect(p.task().state).toBe("done");
  });

  test("time off the screen doesn't add up", async () => {
    const p = await phone(true);
    p.passes(LONG_ENOUGH - 1);
    p.hides();
    p.passes(60_000);
    p.shows();
    p.passes(LONG_ENOUGH - 1);
    expect((await changed(p.room.approve(TASK, p.finger()))).changed.news).toEqual(NEW_AT_WIN);
  });

  test("a menu noticed late doesn't fill up the second: the card counts as covered from the last clear look", async () => {
    const p = await phone(true);
    p.passes(LONG_ENOUGH + 10);
    p.hides("thread", 200);
    p.passes(100);
    expect((await changed(p.room.approve(TASK, p.finger()))).changed.news).toEqual(NEW_AT_WIN);
  });

  test("a deleted task says it has no open review, and nothing is sent", async () => {
    const p = await phone(true);
    p.passes(LONG_ENOUGH);
    const old = p.finger();
    p.deleted();
    await p.drawn();
    const { changed: news } = await changed(p.room.approve(TASK, old));
    expect(news).toEqual({ task: TASK, sent: false, news: [{ kind: "noRound" }], shown: null });
    expect(p.decisions()).toEqual([]);
  });

  test("when numbering goes off, the decision still counts for the round the card showed", async () => {
    const p = await phone(true);
    const old = p.finger();
    p.unnumbered();
    await p.drawn();
    await p.room.approve(TASK, old);
    expect(p.decisions()[0]?.ev).toMatchObject({ round: 1, at: FIRST });
    expect(p.task().state).toBe("done");
  });
});
