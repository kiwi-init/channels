import { omit } from "./omit.ts";
import { GENERAL_ROOM, PLACES_RULES, type Message } from "./protocol.ts";
import { publicView, SHUT } from "./room-rules.ts";
import { packAsks, unpackAsks } from "./state/asks.ts";
import { packEdits, unpackEdits } from "./state/older-edits.ts";
import { packAuthors, unpackAuthors, type Authors } from "./state/authors.ts";
import type { DutyNote, Place } from "./state/types.ts";
import { MAIN, packPlaces, placeKey, unpackPlaces, type Whereabouts } from "./state/places.ts";
import { fold, type FoldBase, type GuardFloor, type RoomsFloor, type Roster } from "./state.ts";

const LETTER_ROOM_RULES = 40;

export interface PublicFold {
  messages: readonly Message[];
  roster: Roster;
  now: number;
  rooms?: RoomsFloor | null | undefined;
  guard?: GuardFloor | null | undefined;
  from: FoldBase | null;
}

export const coversSealed = (base: Pick<FoldBase, "secret">): boolean => !!base.secret?.length;

export const verifiedPublic = (base: FoldBase): boolean => base.publicOnly === true || !coversSealed(base);

const numbered = ({ v, id, from, kind, to, re, room, task, dm, esc, holds, ts, pk, seq, rts, sigOk }: Message): Message => ({
  v,
  id,
  from,
  kind,
  body: `#${seq}`,
  ...(to ? { to } : {}),
  ...(re ? { re } : {}),
  ...(room !== undefined ? { room } : {}),
  ...(task !== undefined ? { task } : {}),
  ...(dm ? { dm } : {}),
  ...(esc ? { esc } : {}),
  ...(holds ? { holds } : {}),
  ts,
  ...(pk !== undefined ? { pk } : {}),
  seq,
  ...(rts !== undefined ? { rts } : {}),
  sigOk,
});

function countedOutside(base: FoldBase, places: ReadonlyMap<number, Whereabouts>, inside: ReadonlySet<number>): FoldBase["placesBefore"] {
  const counts = new Map((base.placesBefore ?? []).map(([place, count, last]) => [placeKey(place), { place, count, last }]));
  const main = counts.get(placeKey(MAIN)) ?? { place: MAIN, count: 0, last: 0 };
  const lastShown = new Map<string, number>();
  for (const [seq, { place }] of places) if (!inside.has(seq)) lastShown.set(placeKey(place), Math.max(lastShown.get(placeKey(place)) ?? 0, seq));
  for (const [seq, { place }] of places) {
    const from = place.kind === "main" || !inside.has(seq) ? undefined : counts.get(placeKey(place));
    if (!from) continue;
    from.count--;
    if (from.last === seq) from.last = lastShown.get(placeKey(place)) ?? 0;
    main.count++;
    main.last = Math.max(main.last, seq);
  }
  counts.set(placeKey(MAIN), main);
  return [...counts.values()].flatMap(({ place, count, last }): [Place, number, number][] => (count > 0 ? [[place, count, last]] : []));
}

export function publicBoard(base: FoldBase): FoldBase {
  const secret = base.secret ?? [];
  const sealed = new Set(secret.map(([id]) => id));
  const places = unpackPlaces(base.olderPlaces);
  const rooms = new Map(base.roomOf);
  const inside = new Set([...rooms, ...[...places].map(([seq, { room }]) => [seq, room] as const)].flatMap(([seq, room]) => (room && sealed.has(room) ? [seq] : [])));
  const closed = new Set([...(base.roomUnknown ?? []), ...inside]);
  for (const [seq, { room }] of places) if (room === null) closed.add(seq);
  for (const [seq] of [...base.chatBy, ...(unpackAuthors(base.authors) ?? [])]) if (!rooms.has(seq) && places.get(seq)?.room === undefined) closed.add(seq);
  for (const [seq, why] of base.rejected) if (why === SHUT.members) closed.add(seq);
  const recent = (base.rules ?? 0) >= LETTER_ROOM_RULES ? base.trust : [];
  const known = new Set([...rooms.keys(), ...places.keys(), ...base.tasks.map((t) => t.id), ...recent.map(([seq]) => seq)]);
  const told = <T>(pairs: [number, T][]): [number, T][] => pairs.filter(([seq]) => !closed.has(seq));
  const toldBy = (packed: Authors | undefined): Authors => packAuthors(new Map(told(unpackAuthors(packed) ?? [])));
  const copied = (why: string): boolean => sealed.size > 0 && why.startsWith("a copy of #");
  const namesNone = (why: string): boolean => [...why.matchAll(/#(\d+)/g)].every(([, seq]) => !closed.has(Number(seq)) && (!copied(why) || known.has(Number(seq))));
  const askHeads = base.askHeads?.filter((h) => !closed.has(h.id) && (h.room === undefined || !sealed.has(h.room)));
  const olderAsks = unpackAsks(base.olderAsks).filter((h) => !closed.has(h.id) && h.room !== undefined && !sealed.has(h.room));
  const toldPlaces = new Map([...places].filter(([seq]) => !closed.has(seq)));
  const olderEdits = unpackEdits(base.olderEdits);
  const askedBy = new Map(told(unpackAuthors(base.askedBy) ?? []));
  const refused = new Set(recent.flatMap(([seq, trust]) => (trust === "refused" ? [seq] : [])));
  const openRoots = new Set(base.threadOf.filter(([seq]) => !inside.has(seq)).map(([, root]) => root));
  const insideRoots = new Set(base.threadOf.filter(([seq]) => inside.has(seq)).map(([, root]) => root));
  const board: FoldBase = {
    ...omit(base, "askedBy", "olderAsks", "olderEdits", "olderPlaces"),
    asks: base.asks.filter((m) => !closed.has(m.seq)).map(numbered),
    answered: told(base.answered),
    ...(askHeads ? { askHeads: askHeads.map((h) => ({ ...h, words: `#${h.id}` })) } : {}),
    ...(olderAsks.length ? { olderAsks: packAsks(olderAsks) } : {}),
    ...(toldPlaces.size ? { olderPlaces: packPlaces(toldPlaces) } : {}),
    chatBy: told(base.chatBy),
    ...(base.authors ? { authors: toldBy(base.authors) } : {}),
    ...(askedBy.size ? { askedBy: packAuthors(askedBy) } : {}),
    roomOf: told(base.roomOf),
    placeOf: base.placeOf.map(([seq, place]) => [seq, closed.has(seq) ? MAIN : place]),
    threadOf: told(base.threadOf),
    threadPeople: base.threadPeople.filter(([root]) => (!closed.has(root) || refused.has(root)) && (openRoots.has(root) || !insideRoots.has(root))),
    reactions: told(base.reactions),
    reactSeqs: base.reactSeqs.filter((seq) => !closed.has(seq)),
    ...(base.placesBefore ? { placesBefore: countedOutside(base, places, inside) } : {}),
    ...(base.leadAsks ? { leadAsks: told(base.leadAsks) } : {}),
    ...(base.leadOwned ? { leadOwned: told(base.leadOwned) } : {}),
    tasks: base.tasks.map((t) => (t.ask !== undefined && closed.has(t.ask) ? omit(t, "ask") : t)),
    ...(base.specs ? { specs: base.specs.filter((sp) => !closed.has(sp.ask)) } : {}),
    edits: [],
    ...(olderEdits ? { olderEdits: packEdits(new Map(told([...olderEdits]))) } : {}),
    deleted: told(base.deleted),
    trust: told(base.trust),
    rejected: told(base.rejected).filter(([, why]) => namesNone(why)),
    ...(base.checks
      ? {
          checks: base.checks
            .filter((c) => !closed.has(c.seq))
            .map((c) => ({
              ...c,
              choices: [],
              ...(c.answer ? { answer: { ...c.answer, choice: "" } } : {}),
              ...(c.answers ? { answers: c.answers.map((a) => ({ ...a, choice: "" })) } : {}),
            })),
        }
      : {}),
    ...(base.offDuty
      ? {
          offDuty: {
            ...base.offDuty,
            notes: base.offDuty.notes.flatMap((n): DutyNote[] =>
              n.kind !== "answer" ? (n.kind === "ticked" && closed.has(n.ask) ? [] : [n]) : closed.has(n.ask) || closed.has(n.seq) ? [] : [{ ...n, said: `#${n.seq}` }],
            ),
          },
        }
      : {}),
    rooms: base.rooms.filter((r) => !sealed.has(r.id)),
    secret: secret.map(([id, { n, seals, leaving }]) => [id, { n, seals, ...(leaving ? { leaving } : {}) }]),
  };
  delete board.publicOnly;
  delete board.passedAsks;
  delete board.stepQuestions;
  return board;
}

export const withoutPlaces = (base: FoldBase): FoldBase => ({ ...omit(base, "olderEdits", "olderPlaces"), rules: Math.min(base.rules ?? 0, PLACES_RULES - 1) });

function openPlaces(base: FoldBase, unverifiedTo: number): FoldBase {
  if (!base.olderPlaces) return base;
  const open = new Set([GENERAL_ROOM, ...base.rooms.map((r) => r.id)]);
  for (const [id] of base.secret ?? []) open.delete(id);
  const all = unpackPlaces(base.olderPlaces);
  const told = new Map([...all].filter(([seq, { room }]) => (typeof room === "string" ? open.has(room) : seq > unverifiedTo)));
  if (told.size === all.size) return base;
  return { ...withoutPlaces(base), ...(told.size ? { olderPlaces: packPlaces(told) } : {}) };
}

export function publicBase({ messages, roster, now, rooms, guard, from }: PublicFold): FoldBase | null {
  const verified = !from || verifiedPublic(from);
  const kept: { base?: FoldBase } = {};
  fold(publicView(messages), roster, now, rooms, guard, verified ? from : publicBoard(from), (b) => void (kept.base = b));
  if (!kept.base) return null;
  const base = openPlaces(kept.base, verified ? 0 : from.n);
  return verified && coversSealed(base) ? { ...base, publicOnly: true } : base;
}
