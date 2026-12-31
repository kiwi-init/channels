import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import { generateIdentity } from "@kiwi/core/identity.ts";
import { personaOf } from "@kiwi/core/personality.ts";
import { PRESETS } from "@kiwi/core/presets.ts";
import type { Message } from "@kiwi/core/protocol.ts";
import { fold, rosterOf, type ChannelState, type FoldBase } from "@kiwi/core/state.ts";
import { summarize } from "@kiwi/core/state/places.ts";
import { AgentLive, AgentSession } from "../src/agent.ts";
import { startRelay } from "../src/relay/bun.ts";
import { joinAgent, joinDevice, joinPerson, kiwiCmd, pairComputer, setupChannel, type OwnerSetup, type PairedComputer } from "./owner.ts";
import { spawnOwned } from "./owned.ts";

setDefaultTimeout(60_000);

const home = mkdtempSync(join(tmpdir(), "kiwi-kept-places-"));
const dataDir = mkdtempSync(join(tmpdir(), "kiwi-kept-places-relay-"));
const was = process.env.KIWI_HOME;
let server: ReturnType<typeof startRelay>;
let s: OwnerSetup;
let computer: PairedComputer;
let written: string[] = [];

const run = <A, E>(e: Effect.Effect<A, E, unknown>) => Effect.runPromise(e.pipe(Effect.provide(AgentLive)) as Effect.Effect<A, E, never>);

interface Inside {
  base: FoldBase | null;
  log: Message[] | null;
  postedBlock: (body: string) => Effect.Effect<string>;
  message: (seq: number, messages: readonly Message[], state: ChannelState) => Effect.Effect<Message | null>;
}

async function seat(name: string, role?: "lead" | "builder"): Promise<AgentSession> {
  const preset = PRESETS.find((p) => p.role === role);
  const { id, ch } = await joinAgent(s, name, computer, preset ? { persona: personaOf(preset) } : {});
  const session = new AgentSession(`kept-${name}`, { ...ch.access, relay: s.relay, code: s.code }, id, () => {});
  (session as unknown as Inside).postedBlock = (body) => Effect.sync(() => (written.push(body), "b1"));
  return session;
}

async function savedAt(session: AgentSession, n: number, oldest: number, unread?: number): Promise<void> {
  await run(session.state());
  const inside = session as unknown as Inside;
  const messages = (await s.ownerCh.history(0)).messages.filter((m) => m.seq !== unread);
  const open = inside.message;
  inside.message = (seq, held, state) => (seq === unread ? Effect.succeed(null) : open(seq, held, state));
  const early = messages.filter((m) => m.seq <= n);
  const kept: { base?: FoldBase } = {};
  const state = fold(early, rosterOf(await s.ownerCh.members()), Date.now(), null, null, null, (base) => void (kept.base = base));
  const recent = <T>(pairs: readonly [number, T][]) => pairs.filter(([seq]) => seq >= oldest);
  const gone = new Map(kept.base!.placeOf.filter(([seq]) => seq < oldest));
  inside.base = {
    ...kept.base!,
    threadOf: recent(kept.base!.threadOf),
    roomOf: recent(kept.base!.roomOf),
    placeOf: recent(kept.base!.placeOf),
    placesBefore: [...summarize(gone, new Map(state.tasks) as never, new Map(state.trust)).values()].map((p) => [p.place, p.count, p.last]),
  };
  inside.log = messages.filter((m) => m.seq > n);
}

const last = async (): Promise<Message> => (await s.ownerCh.history(0)).messages.at(-1)!;

async function refused(what: Effect.Effect<unknown, unknown, unknown>, words: string): Promise<void> {
  const before = (await last()).seq;
  written = [];
  await expect(run(what)).rejects.toThrow(words);
  expect([(await last()).seq, written]).toEqual([before, []]);
}

beforeAll(async () => {
  process.env.KIWI_HOME = home;
  server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir, devNoRateLimits: true });
  s = await setupChannel(server.url.origin, { ownerName: "jon" });
  computer = await pairComputer(s.person);
});

afterAll(() => {
  server.stop(true);
  if (was === undefined) delete process.env.KIWI_HOME;
  else process.env.KIWI_HOME = was;
  for (const d of [dataDir, home]) rmSync(d, { recursive: true, force: true });
});

describe("a kept place is checked like any other", () => {
  test("a note that closes an old direct question is kept in the main chat, and an answer to it is refused, with no line in the doc", async () => {
    const otter = await seat("otter");
    const asked = await run(otter.send("which one?", { to: ["jon"], dm: true, kind: "ask" }));
    const later = await s.ownerCh.send("something else");
    await savedAt(otter, later, later);
    const closed = await run(otter.closeAsk(asked, "found it"));
    expect((await run(otter.state())).state.placeOf.get(closed)).toEqual({ kind: "main" });
    const words = "an answer could land in the wrong place";
    await refused(otter.send("so it is this one", { re: [closed] }), words);
    await refused(otter.reply(closed, "so it is this one", "msg", undefined, {}, true), words);
    await refused(otter.sendToDoc("so it is this one", { key: "room:general", th: "th" }, { re: [closed] }), words);
    await refused(otter.escalate("is it this one?", closed), words);
  });

  test("an answer to a message whose parent can't be opened is refused, also one reply further down", async () => {
    const wader = await seat("wader");
    const before = await s.ownerCh.send("still here");
    const gap = await s.ownerCh.send("can't be opened", { to: ["wader"], dm: true });
    const under = await s.ownerCh.send("under it", { re: [gap] });
    const below = await s.ownerCh.send("and under that", { re: [under] });
    await savedAt(wader, below, 1, gap);
    const { state } = await run(wader.state());
    expect([before, gap, under, below].map((seq) => state.placeOf.has(seq))).toEqual([true, false, true, true]);
    for (const seq of [under, below]) {
      await refused(wader.send("me too", { re: [seq] }), "can't be opened here");
      await refused(wader.sendToDoc("me too", { key: "room:general", th: "th" }, { re: [before, seq] }), `#${seq} can't be opened here`);
    }
  });

  test("a message that answers several goes out only when all of them are in one place", async () => {
    const ruff = await seat("ruff");
    const one = await s.ownerCh.send("one");
    const two = await s.ownerCh.send("two");
    const direct = await s.ownerCh.send("only for you", { to: ["ruff"], dm: true });
    await refused(ruff.send("all of it", { re: [one, direct] }), `#${direct} is in another conversation than #${one}`);
    await refused(ruff.sendToDoc("all of it", { key: "room:general", th: "th" }, { re: [one, direct] }), `#${direct} is in another conversation`);
    await run(ruff.send("both", { re: [one, two] }));
    expect(await last()).toMatchObject({ body: "both", re: [one, two] });
  });

  test("an event without a room never decides where an answer to several goes", async () => {
    const dunlin = await seat("dunlin");
    for (const id of ["design", "plans"]) await s.ownerCh.send("a room", { kind: "event", ev: { op: "room.create", id, name: id } });
    const task = await run(dunlin.taskAdd("a task"));
    const event = await s.ownerCh.send("waits", { kind: "event", ev: { op: "task.wait", task, reason: "an answer" } });
    const design = await s.ownerCh.send("in design", { room: "design" });
    const plans = await s.ownerCh.send("in plans", { room: "plans" });
    const general = await s.ownerCh.send("in general");
    const { state, messages } = await run(dunlin.state());
    expect([state.placeOf.get(event), state.roomOf.get(event)]).toEqual([{ kind: "main" }, undefined]);
    expect((await run(dunlin.whereAll([event], messages, state)))?.room).toBeUndefined();
    for (const re of [
      [event, design],
      [design, event],
    ]) {
      await run(dunlin.send("both", { re }));
      expect(await last()).toMatchObject({ body: "both", re, room: "design" });
      await refused(dunlin.send("both", { re, room: "plans" }), "in another room than the one named");
      await refused(dunlin.sendToDoc("both", { key: "main", th: "th" }, { re }), "in another conversation than this shared doc");
    }
    await refused(dunlin.send("all", { re: [event, design, plans] }), `#${plans} is in another conversation than #${design}`);
    await refused(dunlin.send("all", { re: [event, general, plans] }), `#${plans} is in another conversation than #${general}`);
    await run(dunlin.send("alone", { re: [event], room: "plans" }));
    expect(await last()).toMatchObject({ body: "alone", room: "plans" });
  });

  test("an event that can't be opened takes no answer, also when its place is kept", async () => {
    const plover = await seat("plover");
    const task = await run(plover.taskAdd("a task"));
    const event = await s.ownerCh.send("waits", { kind: "event", ev: { op: "task.wait", task, reason: "an answer" } });
    await savedAt(plover, event, 1);
    const inside = plover as unknown as Inside;
    const open = inside.message;
    inside.message = (seq, held, state) => (seq === event ? Effect.succeed(null) : open(seq, held, state));
    expect((await run(plover.state())).state.placeOf.get(event)).toEqual({ kind: "main" });
    await refused(plover.send("seen", { re: [event] }), "can't be opened here");
  });

  test("a file is uploaded only once the message may go", async () => {
    const knot = await seat("knot");
    const finch = await s.ownerCh.send("for someone else", { to: ["ruff"], dm: true });
    const open = await s.ownerCh.send("for all");
    let uploads = 0;
    const put = knot.ch.fx.putFile;
    knot.ch.fx.putFile = (...given) => (uploads++, put.apply(knot.ch.fx, given));
    const attach = [{ name: "a.txt", mime: "text/plain", bytes: new Uint8Array([104, 105]) }];
    const words = "in a direct thread between two others";
    await refused(knot.send("here", { re: [finch], attach }), words);
    await refused(knot.sendToDoc("here", { key: "main", th: "th" }, { re: [finch], attach }), words);
    await refused(knot.replyPlaced(finch, "here", "msg", undefined, { attach }, true), words);
    await refused(knot.replyPlaced(999_999, "here", "msg", undefined, { attach }, true), "#999999 can't be shown here");
    await refused(knot.send("here", { task: 999_999, attach }), "no task");
    expect(uploads).toBe(0);
    await run(knot.replyPlaced(open, "here", "msg", undefined, { attach }));
    expect((await last()).files?.map((f) => f.name)).toEqual(["a.txt"]);
    expect(uploads).toBe(1);
  });

  test("an edit is refused where an answer is, and a delete still goes out", async () => {
    const ibis = await seat("ibis");
    const asked = await run(ibis.send("which one?", { to: ["jon"], dm: true }));
    const mine = await run(ibis.send("this one?", { re: [asked] }));
    await savedAt(ibis, mine, mine + 1);
    const late = await ibis.ch.send("or that one?", { re: [asked] });
    await refused(ibis.change(late, "that one"), "an edit could land in the wrong place");
    await run(ibis.change(late, null));
    expect((await last()).ev).toEqual({ op: "msg.delete", seq: late });
  });

  test("a recent message in others' direct thread takes no answer from a third seat", async () => {
    const finch = await seat("finch");
    const wren = await seat("wren");
    const theirs = await run(finch.send("only for you", { to: ["jon"], dm: true }));
    expect((await run(wren.state())).state.placeOf.get(theirs)?.kind).toBe("dm");
    const words = "in a direct thread between two others";
    await refused(wren.send("me too", { re: [theirs] }), words);
    await refused(wren.reply(theirs, "me too"), words);
    await refused(wren.escalate("me too?", theirs), words);
  });

  test("a question in a direct thread with a person on two devices goes to the one that wrote, and that is what is reported", async () => {
    const swift = await seat("swift");
    const phone = await joinDevice(s, s.person, "jon");
    expect(phone.id.name).toBe("jon-2");
    for (const [ch, name] of [
      [s.ownerCh, "jon"],
      [phone.ch, "jon-2"],
    ] as const) {
      const said = await ch.send("ask me here", { to: ["swift"], dm: true });
      const asked = await run(swift.escalate("this one?", said));
      expect(asked.to).toEqual([name]);
      expect(await last()).toMatchObject({ seq: asked.seq, to: [name], dm: true, re: [said] });
    }
  });

  test("an answer to someone else on two devices goes to the one that wrote, and a question for my person starts in our own thread", async () => {
    const heron = await seat("heron");
    const person = await generateIdentity("tia-person");
    const tia = await joinPerson(s, "tia", person);
    const phone = await joinDevice(s, person, "tia");
    for (const [ch, name] of [
      [tia.ch, "tia"],
      [phone.ch, "tia-2"],
    ] as const) {
      const said = await ch.send("ask me here", { to: ["heron"], dm: true });
      await run(heron.reply(said, "thanks"));
      expect(await last()).toMatchObject({ to: [name], dm: true, re: [said] });
    }
    const said = await tia.ch.send("and here", { to: ["heron"], dm: true });
    await refused(heron.send("both of you", { re: [said], to: ["tia", "jon"] }), "goes to @tia only");
    const asked = await run(heron.escalate("may I?", said));
    expect(asked.to).toHaveLength(1);
    expect(asked.to[0]).toMatch(/^jon/);
    const question = await last();
    expect([question.seq, question.to, question.dm, question.re, asked.tell]).toEqual([asked.seq, asked.to, true, undefined, "tia"]);
  });
});

describe("an answer reaches the room of a spec, or isn't sent", () => {
  const SPEC = "# A list\n\n## Done when\n- [ ] it is there";
  const approved = async () => {
    const ask = await s.ownerCh.send("a list, please");
    const v = await s.ownerCh.send("", { kind: "event", ev: { op: "spec.set", ask, text: SPEC } });
    await s.ownerCh.send("", { kind: "event", ev: { op: "spec.approve", ask, v } });
    return { ask, room: `spec:${ask}` };
  };
  const landed = async () => {
    const { messages } = await s.ownerCh.history(0);
    const at = messages.at(-1)!;
    return { re: at.re, room: fold(messages, rosterOf(await s.ownerCh.members()), Date.now()).roomOf.get(at.seq) };
  };

  test("with an event that has no room first, the message in the spec's room leads the answer", async () => {
    const plover = await seat("grebe");
    const { ask, room } = await approved();
    const task = await run(plover.taskAdd("a task"));
    const event = await s.ownerCh.send("waits", { kind: "event", ev: { op: "task.wait", task, reason: "an answer" } });
    const comment = await s.ownerCh.send("flat ones only", { re: [ask] });
    for (const re of [
      [event, comment],
      [comment, event],
    ]) {
      await run(plover.send("both", { re }));
      expect(await landed()).toEqual({ re: [comment, event], room });
    }
    await refused(plover.send("alone", { re: [event], room }), `would land in #general, not in #spec-${ask}`);
  });

  test("once the request's place is gone, answers to it and to a listed comment still land in its room, and a line for general's doc is refused", async () => {
    const teal = await seat("teal");
    const { ask, room } = await approved();
    const comment = await s.ownerCh.send("flat ones only", { re: [ask] });
    const last = await s.ownerCh.send("something else");
    await savedAt(teal, last, last);
    let uploads = 0;
    const put = teal.ch.fx.putFile;
    teal.ch.fx.putFile = (...given) => (uploads++, put.apply(teal.ch.fx, given));
    const attach = [{ name: "a.txt", mime: "text/plain", bytes: new Uint8Array([104, 105]) }];
    for (const seq of [ask, comment]) {
      await refused(teal.sendToDoc("ok", { key: "main", th: "th" }, { re: [seq], attach }), "in another conversation than this shared doc");
      expect(uploads).toBe(0);
      const answers = [teal.send("ok", { re: [seq] }), Effect.map(teal.replyPlaced(seq, "ok", "msg", undefined, {}, true), (p) => p.seq), Effect.map(teal.escalate("ok?", seq), (p) => p.seq)];
      for (const answer of answers) {
        const sent = await run(answer);
        expect((await run(teal.state())).state.roomOf.get(sent)).toBe(room);
        expect(await landed()).toEqual({ re: [seq], room });
      }
    }
  });

  test("a comment the spec no longer lists takes no answer either, once its place is gone", async () => {
    const curlew = await seat("curlew");
    const { ask, room } = await approved();
    const comment = await s.ownerCh.send("flat ones only", { re: [ask] });
    const under = await s.ownerCh.send("and round ones?", { re: [comment] });
    for (let i = 0; i < 100; i++) await s.ownerCh.send(`more ${i}`, { re: [ask] });
    await run(curlew.send("while it is kept", { re: [comment] }));
    expect(await landed()).toEqual({ re: [comment], room });
    const end = await s.ownerCh.send("something else");
    await savedAt(curlew, end, end);
    for (const seq of [comment, under]) {
      const words = `an answer to #${seq} would land in #general, not in #spec-${ask}`;
      await refused(curlew.send("ok", { re: [seq] }), words);
      await refused(curlew.replyPlaced(seq, "ok"), words);
      await refused(curlew.sendToDoc("ok", { key: "main", th: "th" }, { re: [seq] }), words);
      await refused(curlew.escalate("ok?", seq), words);
    }
  });

  test("an edit and a delete of a message in a spec's room go out in general, as the room is on the wire", async () => {
    const smew = await seat("smew");
    const { ask, room } = await approved();
    const mine = await run(smew.send("on it", { re: [ask] }));
    expect(await landed()).toMatchObject({ room });
    const rooms: unknown[] = [];
    const send = smew.ch.fx.send;
    smew.ch.fx.send = (body, opts) => (rooms.push(opts?.room), send.call(smew.ch.fx, body, opts));
    await run(smew.change(mine, "on it now"));
    await run(smew.change(mine, null));
    expect(rooms).toEqual([undefined, undefined]);
    expect((await last()).ev).toEqual({ op: "msg.delete", seq: mine });
  });
});

describe("two answers to the same message", () => {
  test("the second goes under the first only when the first is in the same place", async () => {
    const early = await seat("early");
    const late = await seat("late");
    const inTask = await run(early.taskAdd("a task"));
    const asked = await s.ownerCh.send("how is it going?");
    await run(early.answering(asked));
    await early.ch.send("for both", { re: [inTask, asked] });
    const apart = await run(late.replyPlaced(asked, "well"));
    expect(apart.under).toBeUndefined();
    expect(await last()).toMatchObject({ seq: apart.seq, re: [asked] });

    const again = await s.ownerCh.send("and now?");
    const first = await run(early.reply(again, "fine"));
    const second = await run(late.replyPlaced(again, "me too"));
    expect(second.under).toEqual({ answer: first, by: "early" });
    expect(await last()).toMatchObject({ seq: second.seq, re: [first] });
  });
});

describe("a question from a direct thread goes to the person who opened it, or to the Lead", () => {
  test("the one who opened it decides while the whole thread is there, and nothing is sent once the start is gone", async () => {
    await seat("puma", "lead");
    const kite = await seat("kite", "builder");
    const lark = await seat("lark", "builder");

    const byPerson = await s.ownerCh.send("kite, a word", { to: ["kite"], dm: true });
    const kites = await run(kite.send("yes?", { re: [byPerson] }));
    const again = await s.ownerCh.send("go on", { to: ["kite"], dm: true, re: [kites] });
    const toPerson = await run(kite.escalate("glass or flat?", again));
    expect([toPerson.lead, toPerson.to, toPerson.tell]).toEqual([null, ["jon"], null]);

    const byAgent = await run(lark.send("jon, a word", { to: ["jon"], dm: true }));
    const answer = await s.ownerCh.send("go on", { to: ["lark"], dm: true, re: [byAgent] });
    const toLead = await run(lark.escalate("glass or flat?", answer));
    expect([toLead.lead, toLead.to, toLead.tell]).toEqual(["puma", ["puma"], "jon"]);

    const head = (await last()).seq;
    const words = "who started the direct thread with @jon";
    await savedAt(kite, head, byPerson + 1);
    await refused(kite.escalate("and the icons?", again), words);
    await savedAt(lark, head, byAgent + 1);
    await refused(lark.escalate("and the icons?", answer), words);
  });
});

describe("--re takes message numbers only", () => {
  test.each([
    ["send", "typo"],
    ["send", "0"],
    ["send", "4,x"],
    ["ask-human", "-3"],
    ["ask-human", "1.5"],
  ])("kiwi %s --re=%s stops before anything else", async (command, given) => {
    const p = spawnOwned(kiwiCmd([command, "hello", `--re=${given}`]), {
      cwd: home,
      env: { ...process.env, KIWI_HOME: home, KIWI_RELAY: s.relay, KIWI_NO_HOOKS: "1", CLAUDECODE: "" },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    expect(await p.exited).not.toBe(0);
    expect(out + err).toContain("--re takes message numbers");
  });
});
