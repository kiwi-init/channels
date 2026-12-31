import { describe, expect, test } from "bun:test";
import { baseFromWire, toWire } from "@kiwi/core/base-wire.ts";
import { FOLD_RULES, olderRules, type Message } from "@kiwi/core/protocol.ts";
import { publicBase } from "@kiwi/core/public-base.ts";
import { fold, openDirect, type ChannelState, type FoldBase, type Roster } from "@kiwi/core/state.ts";
import { filedIn, packPlaces, placeKey, unpackPlaces } from "@kiwi/core/state/places.ts";
import { whereabouts } from "@kiwi/core/state/where-is.ts";
import saved from "../rust/kiwi-core/vectors/old_places.json";

interface Landing {
  seq: number;
  refused?: string;
  room?: string;
  place?: string;
  root?: number;
  ask?: number;
}

const { now, roster, messages, lands, base37 } = saved as unknown as { now: number; roster: Roster; messages: Message[]; lands: Landing[]; base37: unknown };
const LAST = messages.at(-1)!.seq;
const LATER = 12000;

function landing(s: ChannelState, seq: number): Landing {
  const refused = s.rejected.get(seq);
  const ask = s.tasks.get(seq)?.ask;
  if (refused !== undefined) return { seq, refused };
  return ask === undefined ? { seq, room: s.roomOf.get(seq)!, place: placeKey(s.placeOf.get(seq)!), root: s.threadOf.get(seq)! } : { seq, ask };
}

function on(from: FoldBase | null, through = LAST): { state: ChannelState; base: FoldBase } {
  const kept: { base?: FoldBase } = {};
  const part = messages.filter((m) => m.seq > (from?.n ?? 0) && m.seq <= through);
  const state = fold(part, roster, now, null, null, from, (b) => void (kept.base = b));
  return { state, base: baseFromWire(JSON.parse(JSON.stringify(toWire(kept.base!))))! };
}

const answersTo = (...seqs: number[]) => lands.filter((l) => messages.find((m) => m.seq === l.seq)!.re?.some((r) => seqs.includes(r)));

describe("an answer to an old message lands where its message is (#3553)", () => {
  test("with the full history, as recorded", () => {
    const { state } = on(null);
    expect(lands.map((l) => landing(state, l.seq))).toEqual(lands);
  });

  test("from a saved base, and from a base saved after another, at every cut", () => {
    const whole = on(null).state;
    const first = on(null, 6000).base;
    for (const { seq: cut } of messages.filter((m) => m.seq >= 6000 && m.seq < LAST)) {
      const { state } = on(on(first, cut).base);
      const after = lands.filter((l) => l.seq > cut);
      expect(after.map((l) => landing(state, l.seq))).toEqual(after);
      expect([...state.specs]).toEqual([...whole.specs]);
    }
  });

  test("what the state shows of old messages, and how many each place counts, stay as they were", () => {
    const whole = on(null).state;
    const { state } = on(on(on(null, 6000).base, LATER).base);
    expect(state.placeOf.has(5)).toBe(false);
    expect(state.roomOf.has(5)).toBe(false);
    expect(state.places).toEqual(whole.places);
  });

  test("a base the rules-37 core saved still finds a spec by its request and by the comments it lists", () => {
    const older = baseFromWire(structuredClone(base37))!;
    expect([older.rules, olderRules(older), older.olderPlaces, FOLD_RULES]).toEqual([37, true, undefined, 38]);
    const { state } = on(older);
    for (const l of answersTo(1, 50, 109, 223)) expect(landing(state, l.seq)).toEqual(l);
    expect(landing(state, 12002)).toMatchObject({ room: "general", place: "main" });
  });

  test("a base saved on top of a rules-37 one is still an older one, and answers land the same from both", () => {
    const older = baseFromWire(structuredClone(base37))!;
    const direct = on(older).state;
    for (const { seq: cut } of messages.filter((m) => m.seq > 6000 && m.seq < LAST)) {
      const next = on(older, cut).base;
      expect([next.rules, olderRules(next)]).toEqual([37, true]);
      const { state } = on(next);
      const after = lands.filter((l) => l.seq > cut);
      expect(after.map((l) => landing(state, l.seq))).toEqual(after.map((l) => landing(direct, l.seq)));
    }
  });

  test("answering an old direct message to a person says who can read it, and only there", () => {
    const people: Roster = roster.map((r) => (r.name === "rev" ? { ...r, kind: "human" } : r));
    const read = (who: Roster, from: FoldBase | null, after: number) => {
      const kept: { base?: FoldBase } = {};
      const part = messages.filter((m) => m.seq > after);
      return { state: fold(part, who, now, null, null, from, (b) => void (kept.base = b)), base: kept.base! };
    };
    const first = on(null, 6000).base;
    const { state, base } = read(people, on(first, LATER).base, LATER);
    const sayIn = (state: ChannelState, re: number, saved: unknown) => {
      const filed = filedIn(state, saved);
      const walk = whereabouts(filed, re);
      let step = walk.next();
      while (!step.done) step = walk.next(null);
      return step.value && openDirect(filed, "dev", { parent: { ...step.value, re: [re] } });
    };
    const says = (re: number, saved: unknown) => sayIn(state, re, saved);
    expect(state.placeOf.has(207)).toBe(false);
    expect(says(207, base.olderPlaces)).toBe("Everyone in the channel can read this.");
    expect(says(12012, base.olderPlaces)).toBe("Everyone in the channel can read this.");
    for (const other of [1, 200, 205, 208, 999]) expect(says(other, base.olderPlaces)).toBeNull();
    expect(says(207, undefined)).toBeNull();
    const agents = read(roster, first, 6000);
    expect(sayIn(agents.state, 207, agents.base.olderPlaces)).toBeNull();
    for (const room of [null, "design"]) {
      const elsewhere = packPlaces(new Map([[207, { place: { kind: "dm", with: ["dev", "rev"] }, room }]]));
      expect(says(207, elsewhere)).toBeNull();
    }
  });

  const known = (b: FoldBase | null) => [...unpackPlaces(b!.olderPlaces)].map(([seq]) => seq);
  const first = messages[0]!;
  const letter: Message = { ...first, seq: 213, id: "m213", from: "ana", pk: "pk-ana", to: ["rev"], dm: true, room: "design" };
  const letters = [205, 206, 209, letter.seq];
  const log = [...messages.filter((m) => m.seq < letter.seq), letter, ...messages.filter((m) => m.seq >= 6000)];

  function read(from: FoldBase | null, through: number): FoldBase {
    const kept: { base?: FoldBase } = {};
    const part = log.filter((m) => m.seq > (from?.n ?? 0) && m.seq <= through);
    fold(part, roster, now, null, null, from, (b) => void (kept.base = b));
    return kept.base!;
  }

  test.each([
    ["recent", letter.seq],
    ["old already", 6000],
  ])("a private base, 5,000 messages on and then published, names no sealed message that was %s in it", (_, cut) => {
    const inside: FoldBase = { ...read(null, cut), secret: [["design", { n: 1, seals: [] }]] };
    expect(known(read(inside, LAST))).toEqual(expect.arrayContaining(letters));
    const given = publicBase({ messages: log.filter((m) => m.seq > cut), roster, now, from: inside });
    const next = publicBase({ messages: [{ ...first, seq: LAST + 6000, id: "far" }], roster, now, from: given });
    for (const base of [given, next]) {
      expect(known(base).filter((seq) => letters.includes(seq))).toEqual([]);
      expect(known(base)).toContain(207);
      expect(JSON.stringify(base!.olderPlaces)).not.toContain("design");
      expect(olderRules(base!)).toBe(true);
    }
  });

  test("an old message in a members-only room that isn't sealed keeps its place in the public base", () => {
    const more = { ...first, from: "jow", pk: "pk-jow" };
    const members = [
      { name: "jow", pk: "pk-jow" },
      { name: "ana", pk: "pk-ana" },
    ];
    const inner: Message[] = [
      { ...more, seq: 7000, id: "m7000", kind: "event", body: "", ev: { op: "room.create", id: "hutroom1", name: "hut", members } },
      { ...more, seq: 7001, id: "m7001", room: "hutroom1" },
    ];
    const early = publicBase({ messages: inner, roster, now, from: on(null, 6000).base });
    const given = publicBase({ messages: [{ ...first, seq: 13_000, id: "m13000" }], roster, now, from: early })!;
    expect(unpackPlaces(given.olderPlaces).get(7001)).toEqual({ place: { kind: "main" }, room: "hutroom1" });
    expect(olderRules(given)).toBe(false);
  });

  test("a base no sealed message ever reached is given with every place", () => {
    const own = on(null).base;
    const given = publicBase({ messages, roster, now, from: null })!;
    expect(given.olderPlaces).toEqual(own.olderPlaces);
    expect(olderRules(given)).toBe(false);
  });

  test("a base folded without sealed messages says nothing about where they are", () => {
    const sealed = messages.map((m) => (m.seq === 205 ? ({ ...m, sealed: { room: "hutroom1", n: 1 } } as unknown as Message) : m)).filter((m) => m.seq <= 6000);
    const names = (b: FoldBase | null) => b!.olderPlaces!.names;
    expect(names(on(null, 6000).base)).toContain("design  main");
    expect(names(publicBase({ messages: sealed.filter((m) => m.seq !== 206 && m.seq !== 209), roster, now, from: null }))).not.toContain("design  main");
  });
});
