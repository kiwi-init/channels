import { afterEach, describe, expect, test } from "bun:test";

import type { SendOptions } from "@kiwi/core/client.ts";
import { NUMBERED_OPS, type Event, type Message } from "@kiwi/core/protocol.ts";
import { fold, type Roster } from "@kiwi/core/state.ts";
import { seenBy } from "@kiwi/core/state/assignments.ts";

import type { ChannelIdentityView } from "../desktop/src/bridge.ts";
import type { Keyring } from "../desktop/src/keyring.ts";
import { ChangedError } from "../ios/engine/decide.ts";
import { Room, SentError } from "../ios/engine/room.ts";
import type { RoomView, ShownView } from "../ios/engine/wire.ts";

const T0 = 1_760_000_000_000;
const TASK = 2;
const FIRST = "a".repeat(40);
const SECOND = "b".repeat(40);
const SETTLE = 250;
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
      return say("jow", { kind, body: args[0] as string, ...(ev ? { ev } : {}), ...(to ? { to } : {}) });
    },
    follow: (_code: string, _since: number, on: (ev: unknown) => void): (() => void) => {
      hear = on;
      return () => {};
    },
    presence: async () => null,
  } as unknown as Keyring;
  const seat = { code: "code", label: "jow", idName: "jow", name: "general", pk: "pk-jow", access: { ownerPk: "pk-jow" } } as unknown as ChannelIdentityView;
  const room = new Room(keyring, seat, { emit: (view) => void views.push(view), lost: () => {}, person: () => null, log: () => {}, devices: () => {}, settleMs: SETTLE });
  open.push(room);
  room.front(true);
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

  return {
    room,
    log,
    task,
    given,
    movedToMac: () => {
      given();
      review("mac", SECOND);
    },
    deleted: () => void event("jow", { op: "task.delete", task: TASK, seen: seenBy(fold(log, people, log.length).numbered!, task()), round: 1, at: FIRST }),
    unnumbered: () => void event("jow", { op: "numbered.set", on: false }),
    drawn: () => wait(100),
    settled: () => wait(SETTLE + 100),
    card: () => views.at(-1)!.reviews.find((r) => r.task === TASK),
    justBefore: (happens: () => void) => void (before = happens),
    decisions: () => log.filter((m) => m.from === "jow" && m.ev?.op === "task.update"),
    summaries: () => log.filter((m) => m.kind === "done"),
  };
}

type Phone = Awaited<ReturnType<typeof phone>>;

interface Decision {
  name: string;
  press: (p: Phone, on: ShownView | null) => Promise<number>;
  verdict: "approved" | "rejected";
}
const DECISIONS: Decision[] = [
  { name: "approve", press: (p, on) => p.room.approve(TASK, on), verdict: "approved" },
  { name: "send back", press: (p, on) => p.room.sendBack(TASK, "add a test", on), verdict: "rejected" },
];

async function changed(press: Promise<number>) {
  const e = await press.then(
    () => null,
    (x: unknown) => x,
  );
  if (!(e instanceof ChangedError)) throw new Error(`not refused as changed: ${String(e)}`);
  return e;
}

describe("a phone's decision counts for what the phone showed (T1450)", () => {
  test("a review carries its owner, the round and its commit", async () => {
    const p = await phone(true);
    expect(p.card()).toMatchObject({ owner: "win", on: { round: 1, at: FIRST } });
    expect(p.card()?.on?.seen).toBeGreaterThan(0);
  });

  test("with numbering off a review carries nothing extra, and a decision goes out as before", async () => {
    const p = await phone(false);
    expect(p.card()).toMatchObject({ owner: "win", on: null });
    await p.room.approve(TASK, null);
    expect(p.task().state).toBe("done");
    expect(p.decisions()[0]?.ev).not.toHaveProperty("seen");
  });

  for (const d of DECISIONS) {
    test(`${d.name}: what was shown goes with it, and it counts`, async () => {
      const p = await phone(true);
      await p.settled();
      const on = p.card()!.on!;
      await d.press(p, on);
      expect(p.decisions()).toHaveLength(1);
      expect(p.decisions()[0]?.ev).toMatchObject({ verdict: d.verdict, seen: on.seen, round: 1, at: FIRST });
      expect(p.task().rounds[0]?.result.kind).toBe(d.verdict);
    });

    test(`${d.name}: on something that changed, nothing is sent, the phone names the news, and the next press counts`, async () => {
      const p = await phone(true);
      await p.settled();
      const old = p.card()!.on;
      p.movedToMac();
      await p.drawn();
      const { changed: news, message } = await changed(d.press(p, old));
      expect(p.decisions()).toEqual([]);
      expect(news).toMatchObject({
        task: TASK,
        sent: false,
        news: [
          { kind: "owner", name: "Mac Builder" },
          { kind: "round", round: 2, at: SECOND },
        ],
      });
      expect(message).toBe(`Nothing was sent. T2 was reassigned and is now with Mac Builder. T2 is now in round 2 at ${SECOND}. Check it and press again.`);
      expect(news.shown).toEqual(p.card()!.on);
      await d.press(p, news.shown);
      expect(p.task().rounds[1]?.result.kind).toBe(d.verdict);
    });

    test(`${d.name}: a change that lands under the finger is refused once, although the phone already hands back the new state`, async () => {
      const p = await phone(true);
      await p.settled();
      p.movedToMac();
      await p.drawn();
      const fresh = p.card()!.on;
      const { changed: news } = await changed(d.press(p, fresh));
      expect(p.decisions()).toEqual([]);
      expect(news.news.map((n) => n.kind)).toEqual(["owner", "round"]);
      await d.press(p, fresh);
      expect(p.task().rounds[1]?.result.kind).toBe(d.verdict);
    });

    test(`${d.name}: a new state counts at the first press once it was up for a while`, async () => {
      const p = await phone(true);
      p.movedToMac();
      await p.settled();
      await d.press(p, p.card()!.on);
      expect(p.task().rounds[1]?.result.kind).toBe(d.verdict);
    });

    test(`${d.name}: a change that crosses it on the way is refused by the channel, and the phone names it`, async () => {
      const p = await phone(true);
      await p.settled();
      p.justBefore(p.movedToMac);
      const { changed: news, message } = await changed(d.press(p, p.card()!.on));
      expect(news.sent).toBe(true);
      expect(message).toStartWith("It was sent, but the channel refused it. T2 was reassigned");
      expect(p.task().state).toBe("review");
      await wait(100);
      expect(p.summaries()).toEqual([]);
      await d.press(p, news.shown);
      expect(p.task().rounds[1]?.result.kind).toBe(d.verdict);
    });

    test(`${d.name}: a review that closed meanwhile says so and sends nothing`, async () => {
      const p = await phone(true);
      await p.settled();
      const old = p.card()!.on;
      p.given();
      await p.drawn();
      const { changed: news } = await changed(d.press(p, old));
      expect(news.news).toEqual([{ kind: "owner", name: "Mac Builder" }, { kind: "noRound" }]);
      expect(news.shown).toBeNull();
      expect(p.decisions()).toEqual([]);
    });

    test(`${d.name}: a card drawn before numbering was on doesn't decide`, async () => {
      const p = await phone(true);
      await p.settled();
      const { changed: news } = await changed(d.press(p, null));
      expect(news.news).toEqual([{ kind: "new" }]);
      expect(p.decisions()).toEqual([]);
    });
  }

  test("a change that arrives while the phone is in the background has to be seen first", async () => {
    const p = await phone(true);
    await p.settled();
    p.room.front(false);
    p.movedToMac();
    await p.settled();
    p.room.front(true);
    const { changed: news } = await changed(p.room.approve(TASK, p.card()!.on));
    expect(news.news.map((n) => n.kind)).toEqual(["owner", "round"]);
    expect(p.decisions()).toEqual([]);
    await p.room.approve(TASK, p.card()!.on);
    expect(p.task().state).toBe("done");
  });

  test("a review the person had seen still counts at once after a trip to the background", async () => {
    const p = await phone(true);
    await p.settled();
    p.room.front(false);
    await p.drawn();
    p.room.front(true);
    await p.room.approve(TASK, p.card()!.on);
    expect(p.task().state).toBe("done");
  });

  test("a deleted task says it has no open review, and nothing is sent", async () => {
    const p = await phone(true);
    await p.settled();
    const old = p.card()!.on;
    p.deleted();
    await p.drawn();
    const { changed: news } = await changed(p.room.approve(TASK, old));
    expect(news).toEqual({ task: TASK, sent: false, news: [{ kind: "noRound" }], shown: null });
    expect(p.decisions()).toEqual([]);
  });

  test("when numbering goes off, the decision still names the round the card showed", async () => {
    const p = await phone(true);
    await p.settled();
    const old = p.card()!.on!;
    p.unnumbered();
    await p.drawn();
    expect(p.card()?.on).toBeNull();
    await p.room.approve(TASK, old);
    expect(p.decisions()[0]?.ev).toMatchObject({ round: 1, at: FIRST });
    expect(p.task().state).toBe("done");
  });

  test("a refusal for another reason gives the channel's own words", async () => {
    const p = await phone(true);
    await p.settled();
    p.justBefore(p.deleted);
    const e = await p.room.approve(TASK, p.card()!.on).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(SentError);
    expect(String(e)).toMatch(/T2 wasn't approved: .+/);
  });

  test("a review that just appeared has to be seen first", async () => {
    const p = await phone(true);
    const { changed: news } = await changed(p.room.approve(TASK, p.card()!.on));
    expect(news.news).toEqual([{ kind: "new" }]);
    await p.room.approve(TASK, p.card()!.on);
    expect(p.task().state).toBe("done");
  });
});
