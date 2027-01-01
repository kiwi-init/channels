import { omit } from "./omit.ts";
import { GENERAL_ROOM, PLACES_RULES, type Message } from "./protocol.ts";
import { publicView } from "./room-rules.ts";
import { packAsks, unpackAsks } from "./state/asks.ts";
import { packPlaces, unpackPlaces } from "./state/places.ts";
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
  const unknown = new Set(base.roomUnknown);
  const askHeads = base.askHeads?.filter((h) => !unknown.has(h.id) && (h.room === undefined || !sealed.has(h.room)));
  const olderAsks = unpackAsks(base.olderAsks).filter((h) => h.room !== undefined && !sealed.has(h.room));
  const board: FoldBase = {
    ...omit(base, "olderAsks"),
    asks: base.asks.map(numbered),
    ...(askHeads ? { askHeads: askHeads.map((h) => ({ ...h, words: `#${h.id}` })) } : {}),
    ...(olderAsks.length ? { olderAsks: packAsks(olderAsks) } : {}),
    edits: [],
    ...(base.checks
      ? {
          checks: base.checks.map((c) => ({
            ...c,
            choices: [],
            ...(c.answer ? { answer: { ...c.answer, choice: "" } } : {}),
            ...(c.answers ? { answers: c.answers.map((a) => ({ ...a, choice: "" })) } : {}),
          })),
        }
      : {}),
    ...(base.offDuty ? { offDuty: { ...base.offDuty, notes: base.offDuty.notes.map((n) => (n.kind === "answer" ? { ...n, said: `#${n.seq}` } : n)) } } : {}),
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
