import type { Message } from "./protocol.ts";
import { publicView } from "./room-rules.ts";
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
  const board: FoldBase = {
    ...base,
    asks: base.asks.map(numbered),
    ...(base.askHeads ? { askHeads: base.askHeads.map((h) => ({ ...h, words: `#${h.id}` })) } : {}),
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

export function publicBase({ messages, roster, now, rooms, guard, from }: PublicFold): FoldBase | null {
  const verified = !from || verifiedPublic(from);
  const kept: { base?: FoldBase } = {};
  fold(publicView(messages), roster, now, rooms, guard, verified ? from : publicBoard(from), (b) => void (kept.base = b));
  if (!kept.base) return null;
  return verified && coversSealed(kept.base) ? { ...kept.base, publicOnly: true } : kept.base;
}
