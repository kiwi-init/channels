import { omit } from "./omit.ts";
import { GENERAL_ROOM, PLACES_RULES, type Message } from "./protocol.ts";
import { publicView, SHUT } from "./room-rules.ts";
import { packAsks, unpackAsks } from "./state/asks.ts";
import { packAuthors, unpackAuthors, type Authors } from "./state/authors.ts";
import type { DutyNote } from "./state/types.ts";
import { MAIN, packPlaces, unpackPlaces } from "./state/places.ts";
import { fold, type FoldBase, type GuardFloor, type RoomsFloor, type Roster } from "./state.ts";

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

export function publicBoard(base: FoldBase): FoldBase {
  const secret = base.secret ?? [];
  const sealed = new Set(secret.map(([id]) => id));
  const places = unpackPlaces(base.olderPlaces);
  const closed = new Set(base.roomUnknown);
  const rooms = new Map(base.roomOf);
  for (const [seq, room] of rooms) if (sealed.has(room)) closed.add(seq);
  for (const [seq, { room }] of places) if (room === null || (room !== undefined && sealed.has(room))) closed.add(seq);
  for (const [seq] of [...base.chatBy, ...(unpackAuthors(base.authors) ?? [])]) if (!rooms.has(seq) && places.get(seq)?.room === undefined) closed.add(seq);
  for (const [seq, why] of base.rejected) if (why === SHUT.members) closed.add(seq);
  const told = <T>(pairs: [number, T][]): [number, T][] => pairs.filter(([seq]) => !closed.has(seq));
  const toldBy = (packed: Authors | undefined): Authors => packAuthors(new Map(told(unpackAuthors(packed) ?? [])));
  const namesNone = (why: string): boolean => [...why.matchAll(/#(\d+)/g)].every(([, seq]) => !closed.has(Number(seq)));
  const askHeads = base.askHeads?.filter((h) => !closed.has(h.id) && (h.room === undefined || !sealed.has(h.room)));
  const olderAsks = unpackAsks(base.olderAsks).filter((h) => !closed.has(h.id) && h.room !== undefined && !sealed.has(h.room));
  const toldPlaces = new Map([...places].filter(([seq]) => !closed.has(seq)));
  const board: FoldBase = {
    ...omit(base, "olderAsks", "olderPlaces"),
    asks: base.asks.filter((m) => !closed.has(m.seq)).map(numbered),
    answered: told(base.answered),
    ...(askHeads ? { askHeads: askHeads.map((h) => ({ ...h, words: `#${h.id}` })) } : {}),
    ...(olderAsks.length ? { olderAsks: packAsks(olderAsks) } : {}),
    ...(toldPlaces.size ? { olderPlaces: packPlaces(toldPlaces) } : {}),
    chatBy: told(base.chatBy),
    ...(base.authors ? { authors: toldBy(base.authors) } : {}),
    ...(base.askedBy ? { askedBy: toldBy(base.askedBy) } : {}),
    roomOf: told(base.roomOf),
    placeOf: base.placeOf.map(([seq, place]) => [seq, closed.has(seq) ? MAIN : place]),
    threadOf: told(base.threadOf),
    threadPeople: told(base.threadPeople),
    reactions: told(base.reactions),
    ...(base.leadAsks ? { leadAsks: told(base.leadAsks) } : {}),
    ...(base.leadOwned ? { leadOwned: told(base.leadOwned) } : {}),
    tasks: base.tasks.map((t) => (t.ask !== undefined && closed.has(t.ask) ? omit(t, "ask") : t)),
    ...(base.specs ? { specs: base.specs.filter((sp) => !closed.has(sp.ask)) } : {}),
    edits: [],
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

export const withoutPlaces = (base: FoldBase): FoldBase => ({ ...omit(base, "olderPlaces"), rules: Math.min(base.rules ?? 0, PLACES_RULES - 1) });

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
